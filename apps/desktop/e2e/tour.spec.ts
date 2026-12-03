/**
 * The screens the other specs pass by quickly, filled with demo content for the pictures in `screenshots/`:
 * places (this computer, SSH import, the host form, a connected host), memory (editor, list, project instructions),
 * MCP (form, tools, log, several servers) and skills (list, zip import, an imported skill). It checks that each step
 * works; the SSH host is the private `sshd` of lib/sshd.mjs, the SSH config is a file in the test folder (never
 * ~/.ssh/config).
 */
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chooseFolder, dir, noRendererErrors, shot, startReady } from './helpers';
// @ts-expect-error plain .mjs helper
import { desktopDir } from './lib/launch.mjs';
// @ts-expect-error plain .mjs helper
import { startSshd } from './lib/sshd.mjs';

const REPO = resolve(desktopDir as string, '../..');
const MCP_FIXTURE = resolve(REPO, 'packages/harness/test/fixtures/mcp-server.mjs');
const SSH_HOST = process.env.MOONPIE_E2E_SSH_HOST ?? '127.0.0.1';

test('places, memory, MCP and skills screens with demo content', async () => {
  const work = dir('work-tour');
  const sshDir = dir('sshd-tour');
  const remote = dir('remote-tour');
  mkdirSync(join(remote, 'src'), { recursive: true });
  writeFileSync(join(remote, 'README.md'), '# remote\n');
  const sshd = await startSshd(sshDir);
  const { app, win, call, errors } = await startReady('tour', { mode: 'auto' });
  try {
    // ---------------------------------------------------------------- places
    await win.click('[data-testid=nav-environments]');
    await win.click('[data-testid=places-tab-local]');
    await win.fill('[data-testid=local-path]', REPO);
    await expect(win.getByText('packages', { exact: true }).first()).toBeVisible();
    await shot(win, 'places-local');

    // Import from an SSH config file that lives in the test folder.
    const sshConfig = join(dir('ssh-config'), 'config');
    writeFileSync(
      sshConfig,
      ['Host bastion', '  HostName bastion.example.com', '  User ops', '  Port 2222', '', 'Host build-box', '  HostName 10.0.4.12', '  User dev', '  IdentityFile ~/.ssh/id_ed25519', '  ProxyJump bastion', '', 'Host staging', '  HostName staging.example.com', '  User deploy', ''].join('\n'),
    );
    await win.click('[data-testid=places-tab-ssh]');
    await win.click('[data-testid=ssh-import]');
    await win.fill('[data-testid=ssh-import-path]', sshConfig);
    await win.click('[data-testid=ssh-import-scan]');
    await expect(win.locator('[data-testid=ssh-import-row]')).toHaveCount(3);
    await shot(win, 'places-ssh-import');
    await win.click('[data-testid=ssh-import-apply]');
    await expect(win.locator('[data-testid=ssh-row]')).toHaveCount(3);

    if (sshd) {
      await win.click('[data-testid=ssh-add]');
      await win.fill('[data-testid=ssh-form-name]', 'lab');
      await win.fill('[data-testid=ssh-form-user]', sshd.username);
      await win.fill('[data-testid=ssh-form-host]', SSH_HOST);
      await win.fill('[data-testid=ssh-form-port]', String(sshd.port));
      await win.fill('[data-testid=ssh-form-key]', sshd.keyPath);
      await win.fill('[data-testid=ssh-form-cwd]', remote);
      await shot(win, 'places-ssh-edit');
      await win.click('[data-testid=ssh-save]');
      await win.locator('[data-testid=ssh-row][data-host-name=lab]').click();
      await win.click('[data-testid=ssh-test]');
      await expect(win.locator('[data-testid=hostkey-dialog]')).toBeVisible({ timeout: 30_000 });
      await win.click('[data-testid=hostkey-trust]');
      await expect(win.locator('[data-testid=ssh-test-result]')).toHaveAttribute('data-ok', 'true', { timeout: 30_000 });
      await win.click('[data-testid=ssh-browse]');
      await expect(win.getByText('src', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
      await shot(win, 'places-ssh');
    }

    // ---------------------------------------------------------------- memory
    await win.click('[data-testid=nav-memory]');
    await win.click('[data-testid=memory-new]');
    await win.fill('[data-testid=memory-name]', 'Answer style');
    await win.fill('[data-testid=memory-description]', 'How the user likes answers written');
    await win.fill('[data-testid=memory-content]', '- Short answers first, detail after.\n- Use **metric** units.\n- Show commands in code blocks:\n\n```bash\nnpm run build\n```\n');
    await shot(win, 'memory-edit');
    await win.click('[data-testid=memory-save]');
    await expect(win.locator('[data-testid=memory-row][data-name="Answer style"]')).toBeVisible();
    await call('memory.write', { ref: { scope: 'global' }, name: 'API docs', description: 'Where the API reference lives', type: 'reference', content: 'The API reference is in docs/API.md; the OpenAPI file is docs/openapi.json.' });
    await call('memory.write', { ref: { scope: 'global' }, name: 'Review checklist', description: 'What to check before saying a change is done', type: 'feedback', content: '- Tests pass.\n- Typecheck passes.\n- Docs updated.' });
    await win.click('[data-testid=nav-skills]');
    await win.click('[data-testid=nav-memory]');
    await expect(win.locator('[data-testid=memory-row]')).toHaveCount(3);
    await win.locator('[data-testid=memory-row][data-name="Answer style"]').click();
    await shot(win, 'memory-list');

    // Project instructions of a working folder (the folder chosen for the next session).
    await win.click('[data-testid=nav-sessions]');
    await chooseFolder(win, work);
    await win.click('[data-testid=nav-memory]');
    await win.getByRole('tab', { name: /Project instructions/ }).click();
    await win.fill('[data-testid=instructions-editor]', '# Project instructions\n\nA small web shop. Keep answers short.\n\n## Commands\n\n- Build: `make all`\n- Test: `make test`\n');
    await expect(win.locator('[data-testid=instructions-dirty]')).toBeVisible();
    await shot(win, 'memory-instructions');

    // ------------------------------------------------------------------- MCP
    await win.click('[data-testid=nav-mcp]');
    await win.click('[data-testid=mcp-add]');
    await win.fill('[data-testid=mcp-form-name]', 'fixture');
    await win.fill('[data-testid=mcp-form-command]', 'node');
    await win.fill('[data-testid=mcp-form-args]', MCP_FIXTURE);
    await win.click('[data-testid=mcp-env-add]');
    await win.locator('[data-testid=mcp-env-name]').last().fill('FIXTURE_TOKEN');
    await win.locator('[data-testid=mcp-env-value]').last().fill('demo-token-not-a-secret');
    await shot(win, 'mcp-edit');
    await win.click('[data-testid=mcp-save]');
    const fixture = win.locator('[data-testid=mcp-row][data-name=fixture]');
    await expect(fixture).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });
    await fixture.click();
    await expect(win.locator('[data-testid=mcp-tool][data-tool=echo]')).toBeVisible();
    await shot(win, 'mcp-tools');
    await win.getByRole('tab', { name: /Log/ }).click();
    await expect(win.locator('[data-testid=mcp-log-line]').first()).toBeVisible();
    await shot(win, 'mcp-logs');
    // More servers: one that cannot start and a switched-off HTTP one; one tool of the fixture switched off.
    await call('mcp.save', { name: 'broken', transport: 'stdio', command: 'moonpie-no-such-server', args: [], cwd: null, url: null, enabled: true, envKeys: [], headerKeys: [] });
    await call('mcp.save', { name: 'tracker', transport: 'http', command: null, args: [], cwd: null, url: 'https://tracker.example.com/mcp', enabled: false, envKeys: [], headerKeys: [] });
    await call('mcp.setToolEnabled', { fullName: 'mcp__fixture__crash', enabled: false });
    await expect(win.locator('[data-testid=mcp-row]')).toHaveCount(3);
    await fixture.click();
    await win.getByRole('tab', { name: /Tools/ }).click();
    await expect(win.locator('[data-testid=mcp-tool]').first()).toBeVisible();
    await expect(win.locator('[data-testid=mcp-row][data-name=broken]')).toHaveAttribute('data-state', 'failed', { timeout: 30_000 });
    await shot(win, 'mcp-list');

    // ---------------------------------------------------------------- skills
    await call('skills.create', { name: 'release-notes', description: 'Write release notes from the git log. Use when asked for a changelog.', template: 'workflow' });
    await call('skills.create', { name: 'pr-checklist', description: 'Check a change before it is merged. Use before opening a pull request.', template: 'checklist' });
    await win.click('[data-testid=nav-skills]');
    await win.locator('[data-testid=skill-row][data-name=code-review] [data-testid=skill-view]').click();
    await expect(win.locator('[data-testid=skill-body]')).toContainText('Code review');
    await shot(win, 'skills-list');

    const src = dir('skill-src');
    mkdirSync(join(src, 'zip-skill', 'ref'), { recursive: true });
    writeFileSync(join(src, 'zip-skill', 'SKILL.md'), '---\nname: zip-skill\ndescription: Format a changelog entry. Use when asked to add one.\n---\n\n# zip-skill\n\nRead ref/a.md, then add the entry at the top of CHANGELOG.md.\n');
    writeFileSync(join(src, 'zip-skill', 'ref', 'a.md'), '# Format\n\n- One line per change.\n');
    writeFileSync(join(src, 'zip-skill', 'run.sh'), 'echo changelog\n');
    const zip = join(src, 'zip-skill.zip');
    execFileSync('zip', ['-qr', zip, 'zip-skill'], { cwd: src });
    await win.click('[data-testid=skills-import]');
    await win.click('[data-testid=skill-import-kind-zip]');
    await win.fill('[data-testid=skill-import-path]', zip);
    await win.click('[data-testid=skill-import-run]');
    await expect(win.locator('[data-testid=skill-import-result]')).toHaveAttribute('data-ok', 'true');
    await shot(win, 'skills-import');
    await win.getByRole('button', { name: 'Done' }).click();
    await win.locator('[data-testid=skill-row][data-name=zip-skill] [data-testid=skill-view]').click();
    await expect(win.locator('[data-testid=skill-resources]')).toBeVisible();
    await shot(win, 'skills-view');
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
    await sshd?.stop();
  }
});

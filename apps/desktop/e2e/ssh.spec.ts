import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error plain .mjs helper
import { startSshd } from './lib/sshd.mjs';
import { dir, noRendererErrors, send, shot, startReady, untilIdle } from './helpers';

test('SSH environment: trust-on-first-use dialog with the real fingerprint, remote command, changed-key warning', async () => {
  const sshDir = dir('sshd');
  const remote = dir('remote-work');
  writeFileSync(join(remote, 'remote.txt'), 'hello from the ssh host\n');
  let sshd = await startSshd(sshDir);
  test.skip(!sshd, 'no sshd binary on this machine');
  const { app, win, call, errors } = await startReady('ssh', { mode: 'ask' });
  try {
    const host = await call('ssh.save', { name: 'test-box', host: process.env.MOONPIE_E2E_SSH_HOST ?? '127.0.0.1', port: sshd.port, username: sshd.username, auth: 'key', keyPath: sshd.keyPath, jumpHostId: null, keepaliveSec: 15, defaultCwd: remote });

    // Pick the host in the environment picker.
    await win.click('[data-testid=composer-env]');
    await win.getByRole('tab', { name: /SSH host/ }).click();
    await win.click('[data-testid="env-host-test-box"]');
    await win.fill('[data-testid=env-ssh-path]', remote);
    await win.click('[data-testid=env-ssh-use]');
    await send(win, 'Run this exact command with the bash tool: cat remote.txt');

    // First contact: the dialog shows the key the server really has.
    const dialog = win.locator('[data-testid=hostkey-dialog]');
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toHaveAttribute('data-status', 'unknown');
    await expect(win.locator('[data-testid=hostkey-fingerprint]')).toHaveText(sshd.fingerprint);
    await shot(win, 'ssh-hostkey-trust');
    await win.click('[data-testid=hostkey-trust]');
    await untilIdle(win, 'approve');
    await expect(win.locator('[data-testid=bash-output]').last()).toContainText('hello from the ssh host');
    await shot(win, 'session-ssh');

    // The key is remembered: a test of the host does not ask again.
    const again = await call('ssh.test', { hostId: host.id });
    expect(again.ok).toBe(true);
    expect((await call('ssh.knownHosts')).entries.length).toBe(1);

    // Same address, different host key: a warning, and refusing it fails the connection.
    await call('ssh.disconnect', { hostId: host.id });
    const port = sshd.port;
    await sshd.stop();
    sshd = await startSshd(sshDir, { port, newHostKey: true });
    const pending = call('ssh.test', { hostId: host.id });
    await expect(dialog).toHaveAttribute('data-status', 'changed', { timeout: 30_000 });
    await expect(win.locator('[data-testid=hostkey-fingerprint]')).toHaveText(sshd.fingerprint);
    await shot(win, 'ssh-hostkey-changed');
    await win.click('[data-testid=hostkey-reject]');
    const refused = await pending;
    expect(refused.ok).toBe(false);
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
    await sshd?.stop();
  }
});

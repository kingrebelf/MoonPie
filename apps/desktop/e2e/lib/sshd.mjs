// A private OpenSSH server for the tests: own host key, own authorized_keys, a free high port on loopback, files
// only under `dir`. It touches no system or user SSH configuration. Same approach as the harness test helper.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export async function startSshd(dir, { port, newHostKey = true } = {}) {
  const sshd = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find((p) => existsSync(p));
  if (!sshd) return null;
  mkdirSync(dir, { recursive: true });
  const hostKey = join(dir, 'host_ed25519');
  const userKey = join(dir, 'user_ed25519');
  if (newHostKey) {
    rmSync(hostKey, { force: true });
    rmSync(`${hostKey}.pub`, { force: true });
  }
  if (!existsSync(hostKey)) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
  if (!existsSync(userKey)) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', userKey]);
  const authorized = join(dir, 'authorized_keys');
  copyFileSync(`${userKey}.pub`, authorized);
  chmodSync(authorized, 0o600);
  const p = port ?? (await freePort());
  const sftp = ['/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/lib/ssh/sftp-server'].find((x) => existsSync(x));
  const config = join(dir, 'sshd_config');
  writeFileSync(
    config,
    [`Port ${p}`, 'ListenAddress 127.0.0.1', `HostKey ${hostKey}`, `PidFile ${join(dir, 'sshd.pid')}`, `AuthorizedKeysFile ${authorized}`, 'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes', `Subsystem sftp ${sftp ?? 'internal-sftp'}`, 'LogLevel ERROR', ''].join('\n'),
  );
  const child = spawn(sshd, ['-D', '-e', '-f', config], { stdio: 'ignore' });
  const deadline = Date.now() + 6000;
  for (;;) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(p, '127.0.0.1');
      s.on('connect', () => (s.destroy(), resolve(true)));
      s.on('error', () => resolve(false));
    });
    if (ok) break;
    if (child.exitCode !== null || Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
  const fingerprint = execFileSync('ssh-keygen', ['-lf', `${hostKey}.pub`]).toString().split(/\s+/)[1];
  return {
    port: p,
    username: os.userInfo().username,
    keyPath: userKey,
    fingerprint,
    hostKeyPublic: readFileSync(`${hostKey}.pub`, 'utf8').trim(),
    stop: () =>
      new Promise((resolve) => {
        child.once('close', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 1500).unref();
      }),
  };
}

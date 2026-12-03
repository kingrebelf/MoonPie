import { describe, expect, it } from 'vitest';
import { expandHome, parseJumpSpec, parseSshConfig, splitConfigLine } from '../src/shared/ssh-config';

const home = '/home/me';
const parse = (text: string) => parseSshConfig(text, { home, defaultUser: 'me' });
const host = (text: string, alias: string) => parse(text).hosts.find((h) => h.alias === alias)!;

describe('ssh config import', () => {
  it('reads plain hosts', () => {
    const { hosts, warnings } = parse(`
# comment
Host build
  HostName build.example.com
  User dev
  Port 2222
  IdentityFile ~/.ssh/id_build
  ServerAliveInterval 30
Host plain
`);
    expect(warnings).toEqual([]);
    expect(hosts).toEqual([
      { alias: 'build', host: 'build.example.com', port: 2222, username: 'dev', keyPath: '/home/me/.ssh/id_build', proxyJump: null, keepaliveSec: 30 },
      { alias: 'plain', host: 'plain', port: 22, username: 'me', keyPath: null, proxyJump: null, keepaliveSec: null },
    ]);
  });

  it('applies wildcard defaults, first value wins, and skips pattern-only hosts', () => {
    const text = `
Host a
  User first
Host *.corp a
  User second
  Port 2200
Host *
  User fallback
  ServerAliveInterval 60
Host b.corp
`;
    const { hosts } = parse(text);
    expect(hosts.map((h) => h.alias)).toEqual(['a', 'b.corp']);
    expect(host(text, 'a')).toMatchObject({ username: 'first', port: 2200, keepaliveSec: 60 });
    expect(host(text, 'b.corp')).toMatchObject({ username: 'second', port: 2200 });
  });

  it('options before any Host line apply to all', () => {
    expect(host('User early\nHost x\n  User late\n', 'x').username).toBe('early');
  });

  it('honours negated patterns', () => {
    const text = 'Host * !secret\n  User everyone\nHost secret\nHost open\n';
    expect(host(text, 'secret').username).toBe('me');
    expect(host(text, 'open').username).toBe('everyone');
  });

  it('handles quotes, key=value, case and CRLF', () => {
    const text = 'Host "my box"\r\n  hostname=10.0.0.5\r\n  USER = "dev user"\r\n  IdentityFile "~/keys/my key"\r\n';
    expect(host(text, 'my box')).toMatchObject({ host: '10.0.0.5', username: 'dev user', keyPath: '/home/me/keys/my key' });
    expect(splitConfigLine('Key = "a b" c')).toEqual(['Key', 'a b', 'c']);
    expect(splitConfigLine('# nothing')).toEqual([]);
    expect(splitConfigLine('HostName a#b')).toEqual(['HostName', 'a#b']);
  });

  it('expands %d and %h in IdentityFile and %h in HostName', () => {
    const text = 'Host web\n  HostName %h.example.com\n  IdentityFile %d/.ssh/%h.key\n';
    expect(host(text, 'web')).toMatchObject({ host: 'web.example.com', keyPath: '/home/me/.ssh/web.example.com.key' });
    expect(expandHome('~', home)).toBe(home);
    expect(expandHome('/abs', home)).toBe('/abs');
    expect(expandHome('~other/x', home)).toBe('~other/x');
  });

  it('reads ProxyJump (first hop), and none', () => {
    const text = 'Host a\n  ProxyJump bastion,second\nHost b\n  ProxyJump none\nHost c\n  ProxyJump admin@gw.example.com:2222\n';
    expect(host(text, 'a').proxyJump).toBe('bastion');
    expect(host(text, 'b').proxyJump).toBeNull();
    expect(host(text, 'c').proxyJump).toBe('admin@gw.example.com:2222');
  });

  it('parses jump specs', () => {
    expect(parseJumpSpec('admin@gw.example.com:2222')).toEqual({ username: 'admin', host: 'gw.example.com', port: 2222 });
    expect(parseJumpSpec('gw')).toEqual({ username: null, host: 'gw', port: 22 });
    expect(parseJumpSpec('u@[fe80::1]:2200')).toEqual({ username: 'u', host: 'fe80::1', port: 2200 });
    expect(parseJumpSpec('[::1]')).toEqual({ username: null, host: '::1', port: 22 });
    expect(parseJumpSpec('ssh://u@h:99')).toEqual({ username: 'u', host: 'h', port: 99 });
  });

  it('warns about Match and Include and ignores Match bodies', () => {
    const text = 'Include conf.d/*\nHost a\n  User u\nMatch host a\n  User hacked\n  Port 9\nHost b\n  Port 23\n';
    const { warnings } = parse(text);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/Line 1: Include/);
    expect(warnings[1]).toMatch(/Line 4: Match/);
    expect(host(text, 'a')).toMatchObject({ username: 'u', port: 22 });
    expect(host(text, 'b').port).toBe(23);
  });

  it('falls back on invalid ports and keepalives', () => {
    const text = 'Host a\n  Port banana\n  ServerAliveInterval x\nHost b\n  Port 99999\n  ServerAliveInterval 0\n';
    expect(host(text, 'a')).toMatchObject({ port: 22, keepaliveSec: null });
    expect(host(text, 'b')).toMatchObject({ port: 22, keepaliveSec: 0 });
  });

  it('survives regex metacharacters in patterns', () => {
    expect(() => parse('Host a+b (x) [y]\n  User u\nHost a+b\n')).not.toThrow();
    expect(parse('').hosts).toEqual([]);
  });
});

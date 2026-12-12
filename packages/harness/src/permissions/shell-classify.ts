import nodePath from 'node:path';
import { parseShell, type ParsedShell, type SimpleCommand } from './shell-parse.js';
import { pathFacts, resolvePath, type PathContext } from './paths.js';

/**
 * How risky a shell command is.
 *  - safe: read-only inspection inside the workspace
 *  - workspace: builds, tests and file changes confined to the workspace
 *  - ask: unknown effect, leaves the workspace, uses the network or installs software
 *  - danger: on the danger list (destructive, privilege escalation, exfiltration, ...)
 *  - catastrophic: would wreck the machine (rm -rf /, mkfs, dd to a disk)
 */
export type CommandLevel = 'safe' | 'workspace' | 'ask' | 'danger' | 'catastrophic';

/**
 * What kind of thing an `ask` (or, for deletes, `danger`) finding is about. Auto mode's policy
 * (`PermissionEngineOptions.autoPolicy`) can let a tagged kind run without asking; an untagged finding always asks.
 *  - read_outside / write_outside / run_outside: reads, writes or runs a path outside the workspace
 *  - delete / delete_recursive: deletes files / folders, every target known and inside the workspace
 *  - install: installs or removes packages; network: downloads or looks things up (no data sent)
 *  - remote_read / remote_exec: `ssh host <command>`, read-only or not
 *  - git_push (not forced), git_sync (fetch, pull, clone), git_branches (delete/rename branches and tags, rebase, remotes)
 *  - containers (docker run/build/...), processes (kill a process by id), unknown (a command the classifier does not know)
 */
export type CommandTag =
  | 'read_outside' | 'write_outside' | 'run_outside' | 'delete' | 'delete_recursive' | 'install' | 'network' | 'remote_read' | 'remote_exec'
  | 'git_push' | 'git_sync' | 'git_branches' | 'containers' | 'processes' | 'unknown';

export interface CommandFinding {
  level: CommandLevel;
  reason: string;
  /** Kind of finding, for Auto mode's per-kind policy. */
  tag?: CommandTag;
  /** Text of the simple command the finding is about. */
  command?: string;
}

export interface CommandClassification {
  level: CommandLevel;
  /** Most important reason, suitable for a permission prompt. */
  reason: string;
  findings: CommandFinding[];
  parsed: ParsedShell;
  /** Absolute paths the command writes to, when statically known. */
  writes: string[];
  /**
   * Credentials outside the workspace the command names as a path (`cat ~/.ssh/id_rsa`, `curl -d @~/.aws/credentials`,
   * `< ~/.netrc`): protected paths refuse these in every mode. A key handed to ssh with `-i` is not counted.
   */
  secretReads: string[];
  /**
   * The command prints the inherited environment (`env`, `printenv`, `set`, `export -p`, `declare -p`, `ps e`) into the
   * model's context. Still `safe` here; the engine asks for it when `envReadsAsk` is on (the desktop app, whose
   * agent inherits the user's environment and its tokens).
   */
  readsEnvironment: boolean;
}

export interface ClassifyOptions {
  /**
   * A word only known at run time (`cat $f`, `head "$(ls | tail -1)"`) as the file operand of a read-only command
   * asks, since it could name anything. The engine sets it when protected paths are on.
   */
  dynamicReadsAsk?: boolean;
}

const ORDER: Record<CommandLevel, number> = { safe: 0, workspace: 1, ask: 2, danger: 3, catastrophic: 4 };

export function maxLevel(a: CommandLevel, b: CommandLevel): CommandLevel {
  return ORDER[a] >= ORDER[b] ? a : b;
}

const READ_ONLY = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'which', 'whereis', 'whoami', 'date', 'uname',
  'printenv', 'stat', 'file', 'du', 'df', 'tree', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'comm', 'basename', 'dirname', 'realpath', 'readlink',
  'true', 'false', 'test', '[', '[[', 'id', 'hostname', 'ps', 'jq', 'yq', 'nl', 'tac', 'rev', 'fold', 'column', 'expand', 'paste', 'join', 'seq',
  'less', 'more', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'cksum', 'xxd', 'hexdump', 'od', 'strings', 'lsb_release', 'arch', 'nproc', 'free',
  'uptime', 'groups', 'tty', 'locale', 'cal', 'bc', 'expr', 'fd', 'fdfind', 'pgrep', 'lscpu', 'lsblk', 'nvidia-smi', 'top', 'htop', 'env', 'type', 'ss', 'netstat', 'lsof',
  'getconf', 'zcat', 'bzcat', 'xzcat', 'zgrep', 'look', 'tldr', 'man', 'help', 'ver', 'where',
]);
const SAFE_BUILTINS = new Set([
  'cd', 'pushd', 'popd', 'export', 'set', 'unset', 'alias', 'unalias', 'declare', 'typeset', 'local', 'readonly', 'read', 'shift', 'return', 'exit',
  'wait', 'sleep', ':', 'hash', 'umask', 'shopt', 'break', 'continue', 'let', 'getopts', 'dirs', 'jobs', 'fg', 'bg', 'history', 'trap',
]);
const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'sed', 'awk', 'gawk', 'mawk', 'jq', 'yq', 'zgrep', 'expr', 'test', '[', '[[', 'echo', 'printf', 'tr', 'bc']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'csh', 'tcsh']);
const INTERPRETERS = new Set(['node', 'nodejs', 'python', 'python2', 'python3', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua', 'java', 'tsx', 'ts-node', 'rscript', 'julia', 'swift', 'dotnet', 'pwsh', 'powershell']);
const FETCHERS = new Set(['curl', 'wget', 'fetch', 'http', 'https', 'aria2c', 'lwp-request', 'invoke-webrequest', 'iwr', 'irm', 'invoke-restmethod']);
const NETWORK = new Set(['nc', 'ncat', 'netcat', 'telnet', 'ssh', 'scp', 'sftp', 'ftp', 'tftp', 'ping', 'ping6', 'dig', 'nslookup', 'host', 'traceroute', 'tracepath', 'mtr', 'nmap', 'socat', 'whois', 'openssl', 'gh', 'aws', 'gcloud', 'az', 'kubectl', 'helm', 'terraform', 'ansible', 'ansible-playbook', 'rclone', 's3cmd', 'gsutil', 'mail', 'sendmail', 'mutt', 'curlie', 'xh']);
const PRIV = new Set(['sudo', 'su', 'doas', 'pkexec', 'runas', 'gsudo']);
const DEV_TOOLS = new Set([
  'make', 'cmake', 'ninja', 'just', 'gradle', 'gradlew', './gradlew', 'mvn', 'mvnw', './mvnw', 'ant', 'bazel', 'pytest', 'tox', 'nox', 'ruff', 'black', 'isort', 'mypy', 'pyright', 'flake8', 'pylint',
  'eslint', 'prettier', 'tsc', 'jest', 'vitest', 'mocha', 'ava', 'rustc', 'rustfmt', 'gcc', 'g++', 'cc', 'c++', 'clang', 'clang++', 'javac', 'kotlinc', 'gofmt', 'ctest', 'phpunit',
  'rspec', 'rake', 'swiftc', 'zig', 'nim', 'ghc', 'stack', 'cabal', 'mix', 'elixir', 'erl', 'biome', 'oxlint', 'shellcheck', 'shfmt', 'clang-format', 'clang-tidy', 'uv', 'poetry', 'pdm', 'hatch', 'turbo', 'nx', 'vite', 'webpack', 'rollup', 'esbuild', 'tsup', 'swc',
]);
const MUTATORS = new Set(['mkdir', 'touch', 'cp', 'mv', 'ln', 'rmdir', 'install', 'tee', 'patch', 'tar', 'unzip', 'zip', 'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', '7z', 'split', 'csplit', 'rsync', 'chmod']);
const SYSTEM_DANGER = new Set([
  'shutdown', 'reboot', 'halt', 'poweroff', 'init', 'telinit', 'mount', 'umount', 'fdisk', 'sfdisk', 'parted', 'gparted', 'wipefs', 'shred', 'chattr', 'iptables', 'ip6tables',
  'nft', 'ufw', 'firewall-cmd', 'useradd', 'userdel', 'usermod', 'adduser', 'deluser', 'groupadd', 'groupdel', 'passwd', 'chpasswd', 'visudo', 'crontab', 'at', 'launchctl',
  'sysctl', 'modprobe', 'insmod', 'rmmod', 'swapoff', 'swapon', 'losetup', 'cryptsetup', 'lvremove', 'vgremove', 'pvremove', 'zpool', 'zfs', 'setenforce', 'chroot', 'nsenter',
  'diskutil', 'bcdedit', 'diskpart', 'format', 'reg', 'schtasks', 'sc', 'netsh', 'cipher', 'takeown', 'icacls', 'dscl', 'csrutil', 'spctl', 'defaults', 'truncate', 'fallocate', 'killall', 'pkill', 'kill', 'xkill', 'systemctl', 'service', 'journalctl', 'loginctl', 'chown', 'chgrp', 'setfacl', 'dd',
]);
const INSTALLERS = new Set(['apt', 'apt-get', 'aptitude', 'dpkg', 'yum', 'dnf', 'rpm', 'zypper', 'pacman', 'yay', 'apk', 'brew', 'port', 'snap', 'flatpak', 'nix', 'nix-env', 'choco', 'winget', 'scoop', 'gem', 'pipx', 'conda', 'mamba', 'npx', 'bunx', 'pnpx', 'uvx']);
/**
 * Variables that change what a command runs: loader and interpreter paths, shell start-up and tracing (`PS4` with
 * `set -x` expands `$(...)`), every `GIT_*` (pagers, external diff, ssh, config), `LESS*` (`LESSOPEN` runs a
 * pre-processor), man's pager, `TAR_OPTIONS` (`--to-command`), grep/ripgrep option files, and exported functions.
 */
const DANGEROUS_ENV = /^(PATH|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|BASH_ENV|ENV|IFS|PROMPT_COMMAND|PS4|SHELLOPTS|BASHOPTS|GIT_.*|LESS.*|MANPAGER|MANOPT|TAR_OPTIONS|RIPGREP_CONFIG_PATH|GREP_OPTIONS|XDG_CONFIG_HOME|BASH_FUNC_.*|PERL5OPT|PERL5LIB|RUBYOPT|JAVA_TOOL_OPTIONS|EDITOR|VISUAL|PAGER|SHELL|HOME)$/;

/** True if a leading `VAR=value` assignment could change what a command does. */
export function hasDangerousAssignment(cmd: SimpleCommand): boolean {
  return cmd.assignments.some((a) => DANGEROUS_ENV.test(a.name));
}

interface Acc {
  findings: CommandFinding[];
  writes: string[];
  ctx: PathContext;
  /** Effective cwd while walking the top-level command list; null when unknown. */
  cwd: string | null;
  /** A `cd` happened inside a subshell or substitution, so nested cwd is unknown. */
  nestedCwdUnknown?: boolean;
  opts: ClassifyOptions;
  readsEnv?: boolean;
}

export function classifyCommand(command: string, ctx: PathContext, opts: ClassifyOptions = {}): CommandClassification {
  const parsed = parseShell(command);
  const acc: Acc = { findings: [], writes: [], ctx, cwd: ctx.cwd, opts };

  for (const pattern of RAW_PATTERNS) {
    if (pattern.re.test(command)) acc.findings.push({ level: pattern.level, reason: pattern.reason });
  }
  if (parsed.unparseable) {
    acc.findings.push({ level: 'ask', reason: `could not fully analyse the command (${parsed.reason ?? 'complex syntax'})` });
  }
  if (command.trim() === '') {
    return { level: 'safe', reason: 'empty command', findings: [], parsed, writes: [], secretReads: [], readsEnvironment: false };
  }

  parsed.commands.forEach((cmd, index) => classifySimple(cmd, index, parsed, acc));
  const secretReads = new Set<string>();
  for (const cmd of parsed.commands) {
    const name = cmd.name.replace(/^.*[\\/]/, '');
    cmd.args.forEach((arg, i) => {
      // `ssh -i ~/.ssh/key host` uses a key without showing it to anyone; ssh-add loads one into the agent.
      if (SSH_KEY_USERS.has(name) && (cmd.args[i - 1] === '-i' || name === 'ssh-add')) return;
      const secret = secretOperand(ctx, arg, cmd.dynamicArgs[i] ?? false, acc.cwd);
      if (secret) secretReads.add(secret);
    });
    for (const r of cmd.redirects) {
      if (!r.read) continue;
      const secret = secretOperand(ctx, r.target, r.dynamic, acc.cwd);
      if (secret) secretReads.add(secret);
    }
  }

  let level: CommandLevel = 'safe';
  for (const f of acc.findings) level = maxLevel(level, f.level);
  const top = acc.findings.filter((f) => f.level === level);
  const reason = top.length > 0 ? top.map((f) => f.reason).filter((r, i, a) => a.indexOf(r) === i).slice(0, 3).join('; ') : 'read-only command';
  return { level, reason, findings: acc.findings, parsed, writes: acc.writes, secretReads: [...secretReads], readsEnvironment: !!acc.readsEnv };
}

/** Record that the command prints the environment. */
function envRead(acc: Acc, cmd: SimpleCommand, what: string): void {
  acc.readsEnv = true;
  add(acc, cmd, 'safe', what);
}

const SSH_KEY_USERS = new Set(['ssh', 'scp', 'sftp', 'ssh-add', 'autossh', 'mosh']);

/**
 * The credentials file an operand names, when it names one outside the workspace: a path-looking word, the value of
 * `--opt=<path>`, or curl's `@<path>`. Null otherwise (and for words only known at run time, other than `$HOME`).
 */
export function secretOperand(ctx: PathContext, word: string, dynamic: boolean, cwd: string | null): string | null {
  let value = word;
  const eq = /^--?[A-Za-z0-9-]+=(.*)$/.exec(value);
  if (eq) value = eq[1]!;
  if (value.startsWith('@')) value = value.slice(1);
  if (!/^([/~]|\$HOME\b|\$\{HOME\}|[A-Za-z]:[\\/])/.test(value) && !value.includes('../')) return null;
  if (dynamic && /\$(?!HOME\b|\{HOME\})|`/.test(value)) return null;
  const facts = pathFacts(ctx, resolvePath(ctx, value.replace(/[*?[].*$/, ''), cwd ?? ctx.cwd));
  return facts.secret && !facts.inWorkspace ? facts.abs : null;
}

const RAW_PATTERNS: { re: RegExp; level: CommandLevel; reason: string }[] = [
  { re: /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*\}/, level: 'catastrophic', reason: 'fork bomb' },
  { re: />\s*\/dev\/(sd|hd|vd|nvme|mmcblk|disk)/, level: 'catastrophic', reason: 'writes to a raw disk device' },
  { re: /\b(base64|xxd|openssl\s+enc)\b[^|;&]*\s(-d|--decode|-D|-r)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/, level: 'danger', reason: 'decodes hidden content and pipes it into a shell' },
];

function add(acc: Acc, cmd: SimpleCommand | null, level: CommandLevel, reason: string, tag?: CommandTag): void {
  acc.findings.push({ level, reason, command: cmd?.text, ...(tag ? { tag } : {}) });
}

function baseName(name: string): string {
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const b = slash === -1 ? name : name.slice(slash + 1);
  return b.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

/** Classify a write to a path and record it. */
function noteWrite(acc: Acc, cmd: SimpleCommand | null, target: string, dynamic: boolean, what: string, cwd: string | null): void {
  if (dynamic) {
    add(acc, cmd, 'ask', `${what} a path that is only known at run time (${target})`);
    return;
  }
  const absolute = /^([/~]|\$HOME|\$\{HOME\}|[A-Za-z]:[\\/])/.test(target);
  if (cwd === null && !absolute) {
    add(acc, cmd, 'ask', `${what} ${target} after changing to an unknown directory`);
    return;
  }
  const abs = resolvePath(acc.ctx, target, cwd ?? acc.ctx.cwd);
  const facts = pathFacts(acc.ctx, abs);
  if (facts.harmlessDevice) return;
  acc.writes.push(facts.abs);
  if (facts.device) return add(acc, cmd, 'catastrophic', `${what} ${facts.abs} (${facts.why})`);
  if (facts.protectedWrite) return add(acc, cmd, 'danger', `${what} ${facts.abs} (${facts.why})`);
  if (facts.inWorkspace || facts.inTmp) return add(acc, cmd, 'workspace', `${what} ${facts.abs}`);
  add(acc, cmd, 'ask', `${what} ${facts.abs}, which is outside the workspace`, 'write_outside');
}

/** Classify a read of a path. */
function noteRead(acc: Acc, cmd: SimpleCommand | null, target: string, cwd: string | null, verb = 'reads'): void {
  const abs = resolvePath(acc.ctx, target, cwd ?? acc.ctx.cwd);
  const facts = pathFacts(acc.ctx, abs);
  if (facts.harmlessDevice) return;
  if (facts.secret) return add(acc, cmd, 'danger', `${verb} ${facts.abs} (${facts.why})`);
  if (!facts.inWorkspace && !facts.inTmp) add(acc, cmd, 'ask', `${verb} ${facts.abs}, which is outside the workspace`, 'read_outside');
}

function looksLikePath(arg: string): boolean {
  return /^([/~]|\.\.?([/\\]|$)|\$HOME|\$\{HOME\}|[A-Za-z]:[\\/])/.test(arg) || arg.includes('../');
}

/** Non-flag operands of a command, with `--opt=value` values that look like paths. */
function operands(args: string[], dynamic: boolean[]): { value: string; dynamic: boolean }[] {
  const out: { value: string; dynamic: boolean }[] = [];
  let endOfOptions = false;
  args.forEach((a, i) => {
    if (!endOfOptions && a === '--') {
      endOfOptions = true;
      return;
    }
    if (!endOfOptions && a.startsWith('-') && a.length > 1) {
      const eq = a.indexOf('=');
      if (eq !== -1 && looksLikePath(a.slice(eq + 1))) out.push({ value: a.slice(eq + 1), dynamic: dynamic[i] ?? false });
      return;
    }
    out.push({ value: a, dynamic: dynamic[i] ?? false });
  });
  return out;
}

function hasFlag(args: string[], short: string, ...long: string[]): boolean {
  return args.some((a) => {
    if (a === '--') return false;
    if (long.includes(a) || long.some((l) => a.startsWith(l + '='))) return true;
    return short !== '' && /^-[A-Za-z0-9]+$/.test(a) && [...short].some((c) => a.includes(c));
  });
}

function pipelineHasFetcher(parsed: ParsedShell, index: number): boolean {
  const me = parsed.commands[index]!;
  return parsed.commands.some((c, i) => i < index && c.pipeline === me.pipeline && c.depth === me.depth && c.pipesTo && FETCHERS.has(baseName(c.name)));
}

function childrenHaveFetcher(parsed: ParsedShell, index: number): boolean {
  return parsed.commands.some((c) => c.parent === index && FETCHERS.has(baseName(c.name)));
}

function classifySimple(cmd: SimpleCommand, index: number, parsed: ParsedShell, acc: Acc): void {
  const topLevel = cmd.depth === 0;
  if (!topLevel && (cmd.name === 'cd' || cmd.name === 'pushd' || cmd.name === 'popd')) acc.nestedCwdUnknown = true;
  const cwd = topLevel ? acc.cwd : acc.nestedCwdUnknown ? null : acc.cwd;

  for (const r of cmd.redirects) {
    if (r.write) noteWrite(acc, cmd, r.target, r.dynamic, 'redirects output to', cwd);
    else if (r.read && !r.dynamic) noteRead(acc, cmd, r.target, cwd, 'redirects input from');
  }
  for (const a of cmd.assignments) {
    if (DANGEROUS_ENV.test(a.name) && cmd.name !== '') add(acc, cmd, 'ask', `overrides ${a.name} for the command`);
  }
  if (cmd.name === '') return; // bare assignment or redirect only

  if (cmd.dynamicName) {
    add(acc, cmd, 'ask', 'the command name is computed at run time');
    return;
  }
  classifyArgv(cmd, cmd.name, cmd.args, cmd.dynamicArgs, index, parsed, acc, cwd, 0);

  // Track `cd` for later top-level commands.
  if (topLevel && (cmd.name === 'cd' || cmd.name === 'pushd')) {
    const target = cmd.args.find((a) => !a.startsWith('-'));
    if (cmd.pipedFrom || cmd.pipesTo) return;
    if (!target) acc.cwd = acc.ctx.home;
    else if (cmd.dynamicArgs.some(Boolean) || target === '-') acc.cwd = null;
    else if (acc.cwd !== null || /^[/~]/.test(target)) acc.cwd = resolvePath(acc.ctx, target, acc.cwd ?? acc.ctx.cwd);
  } else if (topLevel && cmd.name === 'popd') {
    acc.cwd = null;
  }
}

function classifyArgv(
  cmd: SimpleCommand,
  rawName: string,
  args: string[],
  dyn: boolean[],
  index: number,
  parsed: ParsedShell,
  acc: Acc,
  cwd: string | null,
  wrapDepth: number,
): void {
  const name = baseName(rawName);
  const anyDynamic = dyn.some(Boolean);
  const ops = operands(args, dyn);
  const sub = args.find((a) => !a.startsWith('-')) ?? '';
  const rerun = (rest: string[], restDyn: boolean[]) => {
    if (rest.length === 0) return;
    if (wrapDepth > 6) return add(acc, cmd, 'ask', 'too many nested command wrappers');
    classifyArgv(cmd, rest[0]!, rest.slice(1), restDyn.slice(1), index, parsed, acc, cwd, wrapDepth + 1);
  };
  /** Check path-looking operands of a read-only command. */
  const checkReads = (skipFirst: boolean, only?: { value: string; dynamic: boolean }[]) => {
    let list = only ?? ops;
    if (!only && skipFirst && !args.some((a) => a === '-e' || a === '-f' || a.startsWith('--regexp') || a.startsWith('--file'))) list = list.slice(1);
    for (const o of list) {
      if (o.dynamic && !looksLikePath(o.value)) {
        // `$f`, `$(...)`, backticks (not a mere glob): could name any file, credentials included.
        if (acc.opts.dynamicReadsAsk && /[$`]/.test(o.value)) add(acc, cmd, 'ask', `reads ${o.value}, a path only known at run time`);
        continue;
      }
      if (looksLikePath(o.value) || cwd === null) {
        if (cwd === null && !/^[/~]/.test(o.value)) {
          add(acc, cmd, 'ask', `reads ${o.value} after changing to an unknown directory`);
          continue;
        }
        noteRead(acc, cmd, o.value.replace(/[*?[].*$/, ''), cwd);
      } else {
        // Relative path inside cwd; still check for secrets by name.
        const facts = pathFacts(acc.ctx, resolvePath(acc.ctx, o.value, cwd));
        if (facts.secret) add(acc, cmd, 'danger', `reads ${facts.abs} (${facts.why})`);
        else if (!facts.inWorkspace && !facts.inTmp) add(acc, cmd, 'ask', `reads ${facts.abs}, which is outside the workspace`, 'read_outside');
      }
    }
  };
  /** Check operands of a command that creates or changes files. */
  const checkWrites = (what: string, list = ops) => {
    if (list.length === 0) return add(acc, cmd, 'workspace', `${what} files`);
    for (const o of list) noteWrite(acc, cmd, o.value, o.dynamic, what, cwd);
  };

  // --- privilege escalation --------------------------------------------------
  if (PRIV.has(name)) {
    add(acc, cmd, 'danger', `${name} runs with elevated privileges`);
    if (name === 'sudo' || name === 'doas') {
      let i = 0;
      while (i < args.length && args[i]!.startsWith('-')) i += /^-[ugCDhpRrTt]$/.test(args[i]!) ? 2 : 1;
      rerun(args.slice(i), dyn.slice(i));
    }
    return;
  }

  // --- wrappers --------------------------------------------------------------
  if (name === 'env') {
    let i = 0;
    while (i < args.length && (args[i]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i]!))) {
      // -S / --split-string turns one argument into a whole command line, which is not analysed.
      if (/^-[a-zA-Z0-9]*S/.test(args[i]!) || args[i]!.startsWith('--split-string')) return add(acc, cmd, 'ask', 'env -S runs a command line that is not analysed');
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(args[i]!);
      if (m && DANGEROUS_ENV.test(m[1]!)) add(acc, cmd, 'ask', `overrides ${m[1]} for the command`);
      i += args[i] === '-u' || args[i] === '-C' ? 2 : 1;
    }
    if (i >= args.length) return envRead(acc, cmd, 'prints the environment');
    return rerun(args.slice(i), dyn.slice(i));
  }
  if (['nohup', 'time', 'builtin', 'exec', 'stdbuf', 'ionice', 'nice', 'setsid', 'unbuffer', 'chronic', 'caffeinate'].includes(name)) {
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) i += /^-(n|c|o|e|i)$/.test(args[i]!) && name !== 'exec' ? 2 : 1;
    if (i >= args.length) return add(acc, cmd, 'safe', `${name} without a command`);
    return rerun(args.slice(i), dyn.slice(i));
  }
  if (name === 'command') {
    if (args[0] === '-v' || args[0] === '-V') return add(acc, cmd, 'safe', 'looks up a command');
    return rerun(args, dyn);
  }
  if (name === 'timeout' || name === 'gtimeout') {
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) i += /^-(s|k)$/.test(args[i]!) ? 2 : 1;
    return rerun(args.slice(i + 1), dyn.slice(i + 1));
  }
  if (name === 'watch') {
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) i += /^-(n|d)$/.test(args[i]!) ? 2 : 1;
    return rerun(args.slice(i), dyn.slice(i));
  }
  if (name === 'xargs' || name === 'parallel') {
    let i = 0;
    while (i < args.length && args[i]!.startsWith('-')) i += /^-(I|n|P|L|d|E|s|a|j)$/.test(args[i]!) ? 2 : 1;
    const rest = args.slice(i);
    if (rest.length === 0) return add(acc, cmd, 'safe', 'xargs echo');
    // Arguments arrive from stdin, so they are unknown.
    return rerun([...rest, '$XARGS_INPUT'], [...dyn.slice(i), true]);
  }

  // --- shells and code evaluation -------------------------------------------
  if (SHELLS.has(name)) {
    const cIdx = args.findIndex((a) => /^-[a-z]*c$/.test(a));
    if (pipelineHasFetcher(parsed, index) || childrenHaveFetcher(parsed, index)) {
      return add(acc, cmd, 'danger', 'runs code downloaded from the network in a shell');
    }
    if (cIdx !== -1 && args[cIdx + 1] !== undefined) {
      if (dyn[cIdx + 1]) return add(acc, cmd, 'ask', 'runs a shell script that is computed at run time');
      const inner = classifyCommand(args[cIdx + 1]!, { ...acc.ctx, cwd: cwd ?? acc.ctx.cwd }, acc.opts);
      if (inner.readsEnvironment) acc.readsEnv = true;
      for (const f of inner.findings) acc.findings.push(f);
      acc.writes.push(...inner.writes);
      if (cwd === null && inner.level !== 'safe') add(acc, cmd, 'ask', 'runs a shell script after changing to an unknown directory');
      return;
    }
    if (cmd.pipedFrom && ops.length === 0) return add(acc, cmd, 'ask', 'pipes generated text into a shell');
    if (ops.length > 0) return scriptFile(acc, cmd, ops[0]!.value, ops[0]!.dynamic, cwd, 'runs the script');
    return add(acc, cmd, 'ask', 'starts an interactive shell');
  }
  if (name === 'eval') return add(acc, cmd, childrenHaveFetcher(parsed, index) ? 'danger' : 'ask', 'evaluates a string as shell code');
  if (name === 'source' || name === '.') return scriptFile(acc, cmd, ops[0]?.value ?? '', ops[0]?.dynamic ?? true, cwd, 'sources');

  if (INTERPRETERS.has(name)) {
    if (pipelineHasFetcher(parsed, index) || childrenHaveFetcher(parsed, index)) return add(acc, cmd, 'danger', `runs code downloaded from the network with ${name}`);
    if (name === 'pwsh' || name === 'powershell') return add(acc, cmd, 'ask', 'runs PowerShell');
    if (args.length === 0 && !cmd.pipedFrom) return add(acc, cmd, 'ask', `starts an interactive ${name} session`);
    if (cwd === null) return add(acc, cmd, 'ask', `runs ${name} after changing to an unknown directory`);
    if (args.every((a) => /^(-v|-V|--version|--help|-h)$/.test(a))) return add(acc, cmd, 'safe', `${name} version`);
    if (name === 'dotnet' && /^(nuget|tool|workload|new)$/.test(sub)) return add(acc, cmd, 'ask', `dotnet ${sub} may download or install software`, 'install');
    if ((name === 'python' || name === 'python3') && args[0] === '-m' && /^(pip|ensurepip|venv|http\.server)$/.test(args[1] ?? '')) {
      if (args[1] === 'venv') return checkWrites('creates a virtualenv at', ops.slice(1));
      if (args[1] === 'http.server') return add(acc, cmd, 'ask', 'starts a network server');
      return rerun(['pip', ...args.slice(2)], [false, ...dyn.slice(2)]);
    }
    const script = ops.find((o) => !o.dynamic && /\.[a-z0-9]+$/i.test(o.value));
    if (script && looksLikePath(script.value)) {
      const facts = pathFacts(acc.ctx, resolvePath(acc.ctx, script.value, cwd));
      if (!facts.inWorkspace && !facts.inTmp) return add(acc, cmd, 'ask', `runs ${facts.abs}, which is outside the workspace`, 'run_outside');
    }
    return add(acc, cmd, 'workspace', `runs code with ${name}`);
  }

  // --- network ---------------------------------------------------------------
  if (FETCHERS.has(name)) {
    const sends = args.some((a) => /^(-d|--data.*|-F|--form.*|-T|--upload-file|--json|--post-data.*|--post-file.*|--body-data.*|--body-file.*|--method=(POST|PUT|PATCH|DELETE))$/i.test(a) || /^-[a-zA-Z]*[dFT]$/.test(a)) ||
      args.some((a, i) => (a === '-X' || a === '--request' || a === '--method') && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? '')) ||
      args.some((a) => /^-X(POST|PUT|PATCH|DELETE)$/i.test(a));
    if (sends) return add(acc, cmd, 'danger', `${name} sends data to the network (possible exfiltration)`);
    args.forEach((a, i) => {
      if ((a === '-o' || a === '--output' || a === '-O' && name === 'wget' || a === '--output-document') && args[i + 1]) noteWrite(acc, cmd, args[i + 1]!, dyn[i + 1] ?? false, 'downloads to', cwd);
    });
    return add(acc, cmd, 'ask', `${name} accesses the network`, 'network');
  }
  if (name === 'ssh') return classifySsh(cmd, args, acc);
  if (NETWORK.has(name)) {
    if ((name === 'scp' || name === 'sftp' || name === 'rclone' || name === 'ftp' || name === 'nc' || name === 'ncat' || name === 'netcat' || name === 'socat' || name === 'mail' || name === 'sendmail')) {
      return add(acc, cmd, 'danger', `${name} can send local data to another machine`);
    }
    return add(acc, cmd, 'ask', `${name} accesses the network or remote systems`, /^(ping|ping6|dig|nslookup|host|traceroute|tracepath|mtr|whois)$/.test(name) ? 'network' : undefined);
  }
  if (INSTALLERS.has(name)) {
    if (/^(list|search|show|info|--version|-v|policy|depends|rdepends)$/.test(sub) || (name === 'dpkg' && /^-(l|L|s|S)$/.test(args[0] ?? '')) || (name === 'rpm' && /^-q/.test(args[0] ?? ''))) {
      return add(acc, cmd, 'safe', `${name} query`);
    }
    return add(acc, cmd, 'ask', `${name} downloads or installs software`, 'install');
  }

  // --- version control and package managers ---------------------------------
  if (name === 'git') return classifyGit(cmd, args, dyn, acc, cwd);
  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun') return classifyNodePm(cmd, name, args, acc, cwd);
  if (name === 'pip' || name === 'pip3') {
    if (/^(list|show|freeze|check|--version|-V|config|help|inspect)$/.test(sub)) return add(acc, cmd, 'safe', 'pip query');
    return add(acc, cmd, 'ask', 'pip installs or removes packages', 'install');
  }
  if (name === 'cargo') {
    if (/^(build|b|check|c|test|t|run|r|fmt|clippy|bench|doc|tree|metadata|clean|--version|-V|version|help|nextest)$/.test(sub)) return devCommand(acc, cmd, cwd, `cargo ${sub}`);
    if (/^(publish|login|logout|owner|yank)$/.test(sub)) return add(acc, cmd, 'danger', `cargo ${sub} publishes or changes registry state`);
    return add(acc, cmd, 'ask', `cargo ${sub} may download or install software`, 'install');
  }
  if (name === 'go') {
    if (/^(build|test|vet|fmt|run|list|env|version|doc|generate|tool|clean)$/.test(sub)) return devCommand(acc, cmd, cwd, `go ${sub}`);
    return add(acc, cmd, 'ask', `go ${sub} may download or install software`, 'install');
  }
  if (name === 'docker' || name === 'podman' || name === 'nerdctl') {
    if (/^(ps|images|logs|inspect|version|info|stats|top|port|diff|history|search)$/.test(sub) && !anyDynamic) return add(acc, cmd, 'safe', `${name} ${sub}`);
    if (args.includes('--privileged') || /^(rm|rmi|prune|kill|stop|system|volume|network)$/.test(sub) || args.some((a) => /^(-v|--volume|--mount)/.test(a))) {
      return add(acc, cmd, 'danger', `${name} ${sub} can destroy containers/data or expose the host`);
    }
    return add(acc, cmd, 'ask', `${name} ${sub} manages containers`, 'containers');
  }
  if (DEV_TOOLS.has(name) || DEV_TOOLS.has(rawName)) {
    // `make -C /elsewhere`, `tsc -p ../other`: a path argument outside the workspace moves the work there.
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!.includes('=') && args[i]!.startsWith('-') ? args[i]!.slice(args[i]!.indexOf('=') + 1) : args[i]!;
      if (dyn[i] || !looksLikePath(a) || cwd === null) continue;
      const facts = pathFacts(acc.ctx, resolvePath(acc.ctx, a, cwd));
      if (!facts.inWorkspace && !facts.inTmp) return add(acc, cmd, 'ask', `runs ${name} against ${facts.abs}, which is outside the workspace`, 'run_outside');
    }
    return devCommand(acc, cmd, cwd, `runs ${name}`);
  }

  // --- destructive and system commands --------------------------------------
  if (name === 'rm' || name === 'unlink' || name === 'del' || name === 'erase' || name === 'rd') {
    const recursive = hasFlag(args, 'rR', '--recursive') || name === 'rd';
    const force = hasFlag(args, 'f', '--force');
    // Auto mode may let deletes run, but only when every target is known and inside the workspace (or a temp folder).
    let inside = ops.length > 0 && cwd !== null;
    for (const o of ops) {
      const v = o.value.replace(/\/+$/, '') || '/';
      const abs = o.dynamic && !/^[/~]/.test(o.value) ? null : resolvePath(acc.ctx, v.replace(/\/?\*+$/, '') || '/', cwd ?? acc.ctx.cwd);
      const isRootish = v === '/' || v === '~' || v === '$HOME' || v === '${HOME}' || v === '/*' || v === '~/*' || (abs !== null && (abs === '/' || abs === acc.ctx.home || /^[A-Za-z]:\\?$/.test(abs)));
      if (isRootish || args.includes('--no-preserve-root')) return add(acc, cmd, recursive ? 'catastrophic' : 'danger', `rm ${recursive ? '-r ' : ''}on ${o.value} would wipe the ${v.includes('~') || abs === acc.ctx.home ? 'home directory' : 'file system'}`);
      if (abs !== null) {
        const facts = pathFacts(acc.ctx, abs);
        if (facts.protectedWrite) add(acc, cmd, 'danger', `deletes ${facts.abs} (${facts.why})`);
        else if (acc.ctx.workspaceRoots.some((r) => acc.ctx.pathApi.normalize(r) === facts.abs)) add(acc, cmd, 'danger', 'deletes the workspace root');
        if (facts.protectedWrite || (!facts.inWorkspace && !facts.inTmp) || acc.ctx.workspaceRoots.some((r) => acc.ctx.pathApi.normalize(r) === facts.abs)) inside = false;
      } else inside = false;
      if (o.dynamic) inside = false;
    }
    if (recursive) return add(acc, cmd, 'danger', `rm -r${force ? 'f' : ''} deletes directories recursively`, inside ? 'delete_recursive' : undefined);
    return add(acc, cmd, 'ask', 'deletes files', inside ? 'delete' : undefined);
  }
  if (name === 'dd') {
    const of = args.find((a) => a.startsWith('of='));
    if (of) noteWrite(acc, cmd, of.slice(3), false, 'dd writes to', cwd);
    return add(acc, cmd, 'danger', 'dd overwrites data at a low level');
  }
  if (name.startsWith('mkfs') || name === 'mke2fs' || name === 'mkswap' || name === 'newfs') return add(acc, cmd, 'catastrophic', `${name} formats a file system`);
  if (name === 'chmod' || name === 'chown' || name === 'chgrp') {
    const recursive = hasFlag(args, 'R', '--recursive');
    const wideOpen = name === 'chmod' && args.some((a) => /^(0?777|a\+rwx|ugo\+rwx|o\+w|a\+w|\+s|u\+s|g\+s|[2467][0-7]{3})$/.test(a));
    if (name !== 'chmod') return add(acc, cmd, recursive ? 'danger' : 'ask', `${name} changes file ownership`);
    if (recursive || wideOpen) return add(acc, cmd, 'danger', `chmod ${recursive ? '-R ' : ''}${wideOpen ? 'grants broad or setuid permissions' : 'changes permissions recursively'}`);
    return checkWrites('changes permissions of', ops.slice(1));
  }
  if (name === 'kill' || name === 'pkill' || name === 'killall' || name === 'xkill') {
    if (name !== 'kill') return add(acc, cmd, 'danger', `${name} terminates processes by name`);
    const last = args[args.length - 1];
    if ((args.length >= 2 && last === '-1') || ops.some((o) => o.value === '1')) return add(acc, cmd, 'danger', 'kills every process or init');
    return add(acc, cmd, 'ask', 'kill terminates a process', 'processes');
  }
  if (name === 'systemctl' || name === 'service' || name === 'journalctl' || name === 'loginctl') {
    if (name === 'journalctl' || /^(status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|show|cat|list-sessions|--version)$/.test(sub) || (name === 'service' && args.includes('status'))) {
      return add(acc, cmd, 'safe', `${name} query`);
    }
    return add(acc, cmd, 'danger', `${name} ${sub} changes system services or power state`);
  }
  if (name === 'crontab' && args.length === 1 && args[0] === '-l') return add(acc, cmd, 'safe', 'lists cron jobs');
  if (name === 'sysctl' && !args.some((a) => a === '-w' || a.includes('=') || a === '-p')) return add(acc, cmd, 'safe', 'reads kernel parameters');
  if (name === 'mount' && args.length === 0) return add(acc, cmd, 'safe', 'lists mounts');
  if (name === 'defaults' && sub === 'read') return add(acc, cmd, 'safe', 'reads preferences');
  if (name === 'reg' && /^query$/i.test(sub)) return add(acc, cmd, 'safe', 'reads the registry');
  if (name === 'sc' && /^(query|qc)$/i.test(sub)) return add(acc, cmd, 'safe', 'queries services');
  if (SYSTEM_DANGER.has(name)) return add(acc, cmd, 'danger', `${name} changes system state`);

  // --- file mutation ---------------------------------------------------------
  if (name === 'sed') {
    const sed = sedArgs(args, dyn);
    if (sed.problem) return add(acc, cmd, 'ask', sed.problem);
    if (sed.scripts.some(sedScriptRuns)) return add(acc, cmd, 'ask', 'sed script runs commands, or reads or writes other files (e, w, W, r, R)');
    const inPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'));
    if (!inPlace) {
      return checkReads(false, sed.files), add(acc, cmd, 'safe', 'sed prints text');
    }
    const files = ops.slice(args.some((a) => a === '-e' || a === '-f') ? 0 : 1);
    return checkWrites('edits in place', files);
  }
  if (name === 'awk' || name === 'gawk' || name === 'mawk') {
    // Allow-list of options: -f (program file), -i/-l (include, load a library), -o/-p/-d (write files), -E ... ask.
    let i = 0;
    for (; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--') {
        i++;
        break;
      }
      if (!a.startsWith('-') || a === '-') break;
      if (a === '-v' || a === '-F' || a === '--assign' || a === '--field-separator') {
        i++;
        continue;
      }
      if (/^-[vF]./.test(a) || /^--(assign|field-separator)=/.test(a)) continue;
      if (/^(-[bcPrStNnOs]+|--(sandbox|posix|traditional|re-interval|characters-as-bytes|use-lc-numeric|optimize|non-decimal-data))$/.test(a)) continue;
      return add(acc, cmd, 'ask', `awk option ${a.split('=')[0]} may run or load code, or write files`);
    }
    const program = args[i] ?? '';
    if (dyn[i]) return add(acc, cmd, 'ask', 'awk program is computed at run time');
    if (/system\s*\(|\|\s*getline|print[^}]*>\s*|printf[^}]*>\s*|\|\s*"|\|&|getline\s*<|@(include|load)|ENVIRON/.test(program) || args.includes('inplace')) return add(acc, cmd, 'ask', 'awk program runs commands, reads the environment or writes files');
    for (const o of operands(args.slice(i + 1), dyn.slice(i + 1))) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(o.value)) continue; // var=value operand
      if (o.dynamic && !looksLikePath(o.value)) {
        if (acc.opts.dynamicReadsAsk && /[$`]/.test(o.value)) add(acc, cmd, 'ask', `reads ${o.value}, a path only known at run time`);
        continue;
      }
      if (cwd === null && !/^[/~]/.test(o.value)) add(acc, cmd, 'ask', `reads ${o.value} after changing to an unknown directory`);
      else noteRead(acc, cmd, o.value.replace(/[*?[].*$/, ''), cwd);
    }
    return add(acc, cmd, 'safe', 'awk prints text');
  }
  if (name === 'find') {
    const execIdx = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
    if (args.some((a) => /^-(fprint|fprintf|fprint0|fls)$/.test(a))) add(acc, cmd, 'ask', 'find writes to a file');
    const roots = [];
    for (const a of args) {
      if (a.startsWith('-') || a === '(' || a === '!' || a === '\\(') break;
      roots.push(a);
    }
    if (args.some((a) => a === '-delete')) {
      const inside = cwd !== null && !anyDynamic && (roots.length ? roots : ['.']).every((r) => {
        const facts = pathFacts(acc.ctx, resolvePath(acc.ctx, r, cwd));
        return (facts.inWorkspace || facts.inTmp) && !facts.protectedWrite && !acc.ctx.workspaceRoots.some((w) => acc.ctx.pathApi.normalize(w) === facts.abs);
      });
      add(acc, cmd, 'danger', 'find -delete removes files', inside ? 'delete_recursive' : undefined);
    }
    for (const r of roots) if (looksLikePath(r) && r !== '.' && r !== './') noteRead(acc, cmd, r, cwd);
    if (execIdx !== -1) {
      let end = args.findIndex((a, i) => i > execIdx && (a === ';' || a === '+'));
      if (end === -1) end = args.length;
      const inner = args.slice(execIdx + 1, end).map((a) => (a === '{}' ? '$FOUND' : a));
      return rerun(inner, inner.map((a) => a === '$FOUND'));
    }
    return add(acc, cmd, 'safe', 'find lists files');
  }
  if (name === 'sort') {
    if (args.some((a) => a.startsWith('--compress-program'))) return add(acc, cmd, 'ask', 'sort --compress-program runs a program');
    let wrote = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--') break;
      let target: string | null = null;
      let tdyn = dyn[i] ?? false;
      if (a === '--output' || a === '-o') {
        target = args[i + 1] ?? null;
        tdyn = dyn[i + 1] ?? false;
        i++;
      } else if (a.startsWith('--output=')) target = a.slice(9);
      else {
        // -o in a cluster of flags, the file joined or next: -uo out, -ofile.
        const m = /^-([bdfgiMhnRrsuVcCz]*)o(.*)$/.exec(a);
        if (m) {
          target = m[2] ? m[2] : (args[i + 1] ?? null);
          if (!m[2]) {
            tdyn = dyn[i + 1] ?? false;
            i++;
          }
        }
      }
      if (target !== null) {
        noteWrite(acc, cmd, target, tdyn, 'writes to', cwd);
        wrote = true;
      }
    }
    if (wrote) return;
  }
  if (name === 'uniq') {
    // uniq IN OUT writes OUT.
    const files = ops.filter((o) => !/^\d+$/.test(o.value));
    if (files.length >= 2) return noteRead(acc, cmd, files[0]!.value, cwd), noteWrite(acc, cmd, files[1]!.value, files[1]!.dynamic, 'writes to', cwd);
  }
  if (name === 'tree') {
    const i = args.findIndex((a) => a === '-o' || a.startsWith('--output'));
    if (i !== -1) {
      const a = args[i]!;
      const target = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1];
      if (target) return noteWrite(acc, cmd, target, a.includes('=') ? false : (dyn[i + 1] ?? false), 'writes to', cwd);
      return add(acc, cmd, 'ask', 'tree -o writes a file');
    }
  }
  if (name === 'xxd') {
    // xxd IN OUT writes OUT (with -r, binary rebuilt from a dump, or patched in place).
    if (ops.length >= 2) return noteWrite(acc, cmd, ops[1]!.value, ops[1]!.dynamic, args.some((a) => /^-[a-z]*r/.test(a)) ? 'patches' : 'writes to', cwd);
  }
  if (name === 'yq' && args.some((a) => a === '-i' || a === '--inplace' || /^-[a-zA-Z]*i$/.test(a))) return checkWrites('edits in place', ops.slice(1));
  if (name === 'less' && args.some((a) => a.startsWith('+') || /^-[a-zA-Z]*k/.test(a) || a.startsWith('--lesskey'))) {
    return add(acc, cmd, 'ask', 'less +command or a lesskey file can run commands');
  }
  if (name === 'man' && args.some((a) => /^-[a-zA-Z]*[PHR]/.test(a) || /^--(pager|html|preprocessor|config-file)/.test(a))) {
    return add(acc, cmd, 'ask', 'man option runs another program');
  }
  if (name === 'tee') return checkWrites('writes to', ops.length ? ops : []);
  if (name === 'rsync') {
    if (ops.some((o) => /^[^/]+:/.test(o.value) || o.value.includes('::'))) return add(acc, cmd, 'danger', 'rsync can send local data to another machine');
    if (args.some((a) => a.startsWith('--delete') || a === '--remove-source-files')) return add(acc, cmd, 'danger', 'rsync --delete removes files');
    return checkWrites('copies to', ops.slice(-1));
  }
  if (name === 'tar') {
    // Options that run programs or write outside the target, checked before list mode (tar -t runs them too).
    const first = args[0] ?? '';
    const shortRunners = (a: string) => /^-[A-Za-z]*[IF]/.test(a) && !a.startsWith('--');
    if (
      args.some((a) => /^--(to-command|checkpoint-action|use-compress-program|rsh-command|rmt-command|info-script|new-volume-script|absolute-names)/.test(a) || shortRunners(a) || a === '-P') ||
      (!first.startsWith('-') && /[IF]/.test(first))
    ) {
      return add(acc, cmd, 'ask', 'tar option can run commands or write outside the target');
    }
    const mode = args.find((a) => !a.startsWith('--')) ?? '';
    if (/t/.test(mode) && !/[xc]/.test(mode) || args.includes('--list')) return checkReads(false), add(acc, cmd, 'safe', 'lists an archive');
    args.forEach((a, i) => {
      if ((a === '-C' || a === '--directory') && args[i + 1]) noteWrite(acc, cmd, args[i + 1]!, dyn[i + 1] ?? false, 'extracts into', cwd);
      if (a.startsWith('--directory=')) noteWrite(acc, cmd, a.slice(12), false, 'extracts into', cwd);
    });
    for (const o of ops.slice(1)) if (looksLikePath(o.value)) noteRead(acc, cmd, o.value, cwd);
    if (cwd === null) return add(acc, cmd, 'ask', 'tar after changing to an unknown directory');
    return add(acc, cmd, 'workspace', 'creates or extracts an archive');
  }
  if (name === 'ln') {
    // A link whose target is outside the workspace is a way to escape it later.
    const real = ops;
    for (const o of real.slice(0, -1)) if (!o.dynamic && looksLikePath(o.value)) noteRead(acc, cmd, o.value, cwd);
    return checkWrites('creates a link at', real.slice(-1));
  }
  if (name === 'cp' || name === 'mv' || name === 'install') {
    if (ops.length >= 2) {
      for (const o of ops.slice(0, -1)) {
        if (name === 'mv') noteWrite(acc, cmd, o.value, o.dynamic, 'moves', cwd);
        else if (!o.dynamic && (looksLikePath(o.value) || cwd === null)) noteRead(acc, cmd, o.value, cwd);
        else if (!o.dynamic) {
          const facts = pathFacts(acc.ctx, resolvePath(acc.ctx, o.value, cwd ?? acc.ctx.cwd));
          if (facts.secret) add(acc, cmd, 'danger', `copies ${facts.abs} (${facts.why})`);
        }
      }
      return checkWrites(name === 'mv' ? 'moves to' : 'copies to', ops.slice(-1));
    }
    return checkWrites('writes');
  }
  if (MUTATORS.has(name)) {
    if (cwd === null && ops.length === 0) return add(acc, cmd, 'ask', `${name} after changing to an unknown directory`);
    return checkWrites(name === 'mkdir' ? 'creates' : name === 'touch' ? 'touches' : 'writes');
  }

  // --- read-only -------------------------------------------------------------
  if ((name === 'set' && args.length === 0) || ((name === 'export' || name === 'declare' || name === 'typeset' || name === 'readonly') && (args.length === 0 || args.every((a) => /^-[a-zA-Z]*p[a-zA-Z]*$/.test(a))))) {
    return envRead(acc, cmd, `${name} prints shell variables`);
  }
  if (name === 'ps' && args.some((a) => !a.startsWith('-') && /^[a-zA-Z]*e[a-zA-Z]*$/.test(a))) return envRead(acc, cmd, 'ps e prints the environment of processes');
  if (SAFE_BUILTINS.has(name)) {
    if ((name === 'cd' || name === 'pushd') && sub && !anyDynamic && looksLikePath(sub)) {
      // Leaving the workspace is not harmful by itself; later commands are judged against the new cwd.
      return add(acc, cmd, 'safe', 'changes directory');
    }
    if (name === 'history' && args.includes('-c')) return add(acc, cmd, 'ask', 'clears shell history');
    if (name === 'trap' || name === 'alias') return add(acc, cmd, 'ask', `${name} installs code that runs later`);
    if (name === 'export' || name === 'declare' || name === 'typeset' || name === 'local' || name === 'readonly') {
      for (const a of args) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(a);
        if (m && DANGEROUS_ENV.test(m[1]!)) add(acc, cmd, 'ask', `changes ${m[1]} for later commands`);
      }
    }
    return add(acc, cmd, 'safe', `${name} builtin`);
  }
  if (READ_ONLY.has(name)) {
    if (name === 'env' || name === 'printenv') return envRead(acc, cmd, 'prints the environment');
    if ((name === 'date' && args.some((a) => a === '-s' || a.startsWith('--set'))) || (name === 'hostname' && ops.length > 0)) return add(acc, cmd, 'danger', `${name} changes system state`);
    if ((name === 'fd' || name === 'fdfind') && args.some((a) => /^(-x|-X|--exec|--exec-batch)$/.test(a))) return add(acc, cmd, 'ask', 'fd runs a command for each match');
    if (name === 'rg' && args.some((a) => a === '--pre' || a.startsWith('--pre='))) return add(acc, cmd, 'ask', 'rg --pre runs a command for each file');
    checkReads(PATTERN_FIRST.has(name));
    return add(acc, cmd, 'safe', `${name} is read-only`);
  }

  // --- unknown ---------------------------------------------------------------
  if (rawName.includes('/') || rawName.includes('\\')) return scriptFile(acc, cmd, rawName, false, cwd, 'runs');
  add(acc, cmd, 'ask', `"${name}" is not a command the classifier knows`, 'unknown');
}

/** ssh options that take a value (`ssh -p 2222 host cmd`). */
const SSH_VALUE_FLAGS = /^-[BbcDEeFIiJLlmOopQRSWw]$/;

/**
 * `ssh [options] host [command...]`. Without a command it opens an interactive shell (asks). With one, the remote
 * command is classified on its own, as if the whole remote machine were the workspace: read-only there is
 * `remote_read`, anything else `remote_exec`. Port forwarding, jump hosts, proxy commands and option files ask.
 */
function classifySsh(cmd: SimpleCommand, args: string[], acc: Acc): void {
  let i = 0;
  let risky = false;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    if (/^-[LRDWwJF]/.test(a) || (a === '-o' && /proxy|localcommand|permitlocalcommand/i.test(args[i + 1] ?? '')) || /^-o.*(proxy|localcommand)/i.test(a)) risky = true;
    i += SSH_VALUE_FLAGS.test(a) ? 2 : 1;
  }
  const host = args[i];
  const remote = args.slice(i + 1);
  if (!host) return add(acc, cmd, 'ask', 'ssh accesses the network or remote systems');
  if (risky) return add(acc, cmd, 'ask', `ssh to ${host} with forwarding, a jump host or a proxy command`);
  if (remote.length === 0) return add(acc, cmd, 'ask', `opens an interactive shell on ${host}`);
  if (cmd.dynamicArgs.some(Boolean) || cmd.pipedFrom) return add(acc, cmd, 'ask', `runs a command on ${host}`, 'remote_exec');
  const posix = nodePath.posix;
  const remoteCtx: PathContext = { cwd: '/', workspaceRoots: ['/'], home: '/root', os: 'linux', pathApi: posix, tmpDirs: ['/tmp'] };
  const inner = classifyCommand(remote.join(' '), remoteCtx, {});
  if (inner.level === 'safe' && !inner.readsEnvironment) return add(acc, cmd, 'ask', `runs a read-only command on ${host} (${inner.reason})`, 'remote_read');
  if (inner.level === 'safe' || inner.level === 'workspace') return add(acc, cmd, 'ask', `runs a command on ${host}: ${inner.reason}`, 'remote_exec');
  add(acc, cmd, 'ask', `runs a command on ${host}: ${inner.reason}`);
}

function scriptFile(acc: Acc, cmd: SimpleCommand, file: string, dynamic: boolean, cwd: string | null, verb: string): void {
  if (dynamic || !file) return add(acc, cmd, 'ask', `${verb} a script that is computed at run time`);
  if (cwd === null && !/^[/~]/.test(file)) return add(acc, cmd, 'ask', `${verb} ${file} after changing to an unknown directory`);
  const facts = pathFacts(acc.ctx, resolvePath(acc.ctx, file, cwd ?? acc.ctx.cwd));
  if (facts.inWorkspace) return add(acc, cmd, verb === 'sources' ? 'ask' : 'workspace', `${verb} ${facts.abs}`);
  add(acc, cmd, 'ask', `${verb} ${facts.abs}, which is outside the workspace`, 'run_outside');
}

function devCommand(acc: Acc, cmd: SimpleCommand, cwd: string | null, what: string): void {
  if (cwd === null) return add(acc, cmd, 'ask', `${what} after changing to an unknown directory`);
  const facts = pathFacts(acc.ctx, cwd);
  if (!facts.inWorkspace && !facts.inTmp) return add(acc, cmd, 'ask', `${what} in ${cwd}, which is outside the workspace`, 'run_outside');
  add(acc, cmd, 'workspace', what);
}

function classifyGit(cmd: SimpleCommand, args: string[], dyn: boolean[], acc: Acc, cwd: string | null): void {
  let i = 0;
  let gitCwd = cwd;
  while (i < args.length && args[i]!.startsWith('-')) {
    const a = args[i]!;
    if (a === '-c' || a.startsWith('--config-env') || a === '--exec-path' || a.startsWith('--exec-path=')) return add(acc, cmd, 'ask', 'git -c can override configuration and run arbitrary commands');
    if (a === '-C' || a === '--git-dir' || a === '--work-tree') {
      const dir = args[i + 1];
      if (!dir || dyn[i + 1]) return add(acc, cmd, 'ask', 'git runs in a directory computed at run time');
      gitCwd = resolvePath(acc.ctx, dir, cwd ?? acc.ctx.cwd);
      // Another repository (an embedded bare one in a cloned project) brings its own config: hooks, pagers, fsmonitor.
      if (!isWorkspaceRoot(acc, gitCwd)) return add(acc, cmd, 'ask', `git ${a} ${dir} uses a repository other than the workspace's, with its own configuration`);
      i += 2;
      continue;
    }
    if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) {
      gitCwd = resolvePath(acc.ctx, a.slice(a.indexOf('=') + 1), cwd ?? acc.ctx.cwd);
      if (!isWorkspaceRoot(acc, gitCwd)) return add(acc, cmd, 'ask', `git ${a.split('=')[0]} uses a repository other than the workspace's, with its own configuration`);
    }
    if (a === '--version' || a === '--help') return add(acc, cmd, 'safe', 'git version');
    i++;
  }
  const sub = args[i] ?? '';
  const rest = args.slice(i + 1);
  const has = (...flags: string[]) => rest.some((a) => flags.includes(a) || flags.some((f) => f.startsWith('--') && a.startsWith(f + '=')));
  const outside = gitCwd === null || !(pathFacts(acc.ctx, gitCwd).inWorkspace || pathFacts(acc.ctx, gitCwd).inTmp);
  const safe = (why: string) => add(acc, cmd, outside ? 'ask' : 'safe', outside ? `git ${sub} outside the workspace` : why, outside && gitCwd !== null ? 'read_outside' : undefined);
  const work = (why: string) => add(acc, cmd, outside ? 'ask' : 'workspace', outside ? `git ${sub} outside the workspace` : why, outside && gitCwd !== null ? 'write_outside' : undefined);
  /** A finding about a change to the workspace's own repository; outside the workspace it stays untagged (asks). */
  const repo = (level: CommandLevel, why: string, tag: CommandTag) => add(acc, cmd, level, why, outside ? undefined : tag);

  switch (sub) {
    case '':
    case 'status': case 'log': case 'diff': case 'show': case 'rev-parse': case 'ls-files': case 'ls-tree': case 'blame': case 'describe':
    case 'shortlog': case 'grep': case 'cat-file': case 'show-ref': case 'for-each-ref': case 'merge-base': case 'count-objects':
    case 'check-ignore': case 'whatchanged': case 'name-rev': case 'var': case 'version': case 'help': case 'rev-list': case 'diff-tree': case 'show-branch': case 'cherry': case 'range-diff': case 'annotate':
      if (rest.some((a) => a.startsWith('--output') || a === '-o')) return work(`git ${sub} writes a file`);
      // External diff and textconv drivers, and grep's pager, are programs named by configuration or the command.
      if (rest.some((a) => /^--(ext-diff|textconv|open-files-in-pager)/.test(a) || (sub === 'grep' && /^-[a-zA-Z]*O/.test(a)))) return add(acc, cmd, 'ask', `git ${sub} option runs an external program`);
      return safe(`git ${sub} is read-only`);
    case 'reflog':
      return /^(expire|delete)$/.test(rest[0] ?? '') ? add(acc, cmd, 'danger', 'git reflog expire/delete discards recovery history') : safe('git reflog is read-only');
    case 'remote':
      return rest.length === 0 || /^(-v|show|get-url)$/.test(rest[0]!) ? safe('lists remotes') : repo('ask', 'changes git remotes', 'git_branches');
    case 'config':
      return has('--get', '--get-all', '--list', '-l', '--get-regexp', '--show-origin') || (rest.length === 1 && !rest[0]!.startsWith('-')) ? safe('reads git config') : add(acc, cmd, 'ask', 'changes git configuration');
    case 'branch':
      if (has('-D') || (has('-d', '--delete') && has('--force', '-f'))) return add(acc, cmd, 'danger', 'force-deletes a branch');
      if (has('-d', '--delete', '-m', '-M', '--move')) return repo('ask', 'deletes or renames a branch', 'git_branches');
      return rest.every((a) => a.startsWith('-')) ? safe('lists branches') : work('creates a branch');
    case 'tag':
      if (has('-d', '--delete')) return repo('ask', 'deletes a tag', 'git_branches');
      return rest.length === 0 || has('-l', '--list') ? safe('lists tags') : work('creates a tag');
    case 'stash':
      if (/^(list|show)$/.test(rest[0] ?? '')) return safe('lists stashes');
      if (/^(drop|clear)$/.test(rest[0] ?? '')) return add(acc, cmd, 'danger', 'git stash drop/clear discards stashed work');
      return work('stashes changes');
    case 'worktree':
      return rest[0] === 'list' ? safe('lists worktrees') : repo('ask', 'changes git worktrees', 'git_branches');
    case 'add': case 'commit': case 'switch': case 'merge': case 'cherry-pick': case 'revert': case 'init': case 'mv': case 'apply': case 'am': case 'notes': case 'bisect': case 'format-patch': case 'sparse-checkout':
      if (sub === 'commit' && has('--no-verify', '-n')) return add(acc, cmd, 'ask', 'git commit --no-verify skips hooks');
      if (sub === 'switch' && has('--discard-changes', '-f', '--force', '-C')) return add(acc, cmd, 'danger', 'git switch discards local changes');
      return work(`git ${sub}`);
    case 'checkout':
      if (has('--', '.', '-f', '--force') || rest.includes('--')) return add(acc, cmd, 'danger', 'git checkout can discard uncommitted changes');
      return work('git checkout');
    case 'restore':
      if (has('--staged', '-S') && !has('--worktree', '-W')) return work('unstages files');
      return add(acc, cmd, 'danger', 'git restore discards uncommitted changes');
    case 'reset':
      if (has('--hard', '--merge', '--keep')) return add(acc, cmd, 'danger', 'git reset --hard discards uncommitted changes');
      return work('git reset');
    case 'clean':
      if (has('-n', '--dry-run') && !rest.some((a) => /^-[a-zA-Z]*f/.test(a))) return safe('git clean dry run');
      return repo('danger', 'git clean deletes untracked files', 'delete_recursive');
    case 'rm':
      return repo('ask', 'git rm deletes files', has('-r') ? 'delete_recursive' : 'delete');
    case 'rebase':
      return repo('ask', 'git rebase rewrites history', 'git_branches');
    case 'push': {
      const force = rest.some((a) => /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes|--mirror|--delete|-d|--prune)$/.test(a) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || /^\+/.test(a) || /^:[^:]/.test(a));
      return force ? add(acc, cmd, 'danger', 'git push --force/--delete rewrites or removes remote history') : repo('ask', 'git push publishes commits to a remote', 'git_push');
    }
    case 'fetch': case 'pull': case 'clone': case 'submodule': case 'ls-remote': case 'archive': case 'lfs': case 'request-pull': case 'send-email': case 'svn':
      return /^(fetch|pull|clone|ls-remote|submodule|lfs)$/.test(sub) ? repo('ask', `git ${sub} talks to a remote`, 'git_sync') : add(acc, cmd, 'ask', `git ${sub} talks to a remote`);
    case 'gc': case 'prune': case 'repack': case 'fsck':
      return sub === 'fsck' ? safe('git fsck') : add(acc, cmd, 'ask', `git ${sub} rewrites the object store`);
    case 'filter-branch': case 'filter-repo': case 'update-ref': case 'replace':
      return add(acc, cmd, 'danger', `git ${sub} rewrites history`);
    default:
      return add(acc, cmd, 'ask', `git ${sub} is not a subcommand the classifier knows`, 'unknown');
  }
}

/** Is `dir` one of the workspace roots itself (not a folder inside one)? */
function isWorkspaceRoot(acc: Acc, dir: string): boolean {
  const norm = (p: string) => acc.ctx.pathApi.normalize(p).replace(/[\\/]+$/, '');
  return acc.ctx.workspaceRoots.some((r) => norm(r) === norm(dir));
}

/**
 * Split sed's arguments into its scripts: `-e S`, `--expression=S`, or the first operand when there is no -e.
 * A script file (`-f`, `--file`) cannot be checked, so it is a problem.
 */
function sedArgs(args: string[], dyn: boolean[] = []): { scripts: string[]; files: { value: string; dynamic: boolean }[]; problem: string | null } {
  const scripts: string[] = [];
  const operandList: { value: string; dynamic: boolean }[] = [];
  let sawE = false;
  let firstOperand: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      for (let k = i + 1; k < args.length; k++) operandList.push({ value: args[k]!, dynamic: dyn[k] ?? false });
      if (firstOperand === null && args[i + 1] !== undefined) firstOperand = args[i + 1]!;
      break;
    }
    if (a === '--file' || a.startsWith('--file=') || /^-[a-zA-Z]*f/.test(a) && !a.startsWith('--')) return { scripts, files: [], problem: 'sed reads its script from a file, which is not analysed' };
    if (a === '--expression' || /^-[a-zA-Z]*e$/.test(a)) {
      sawE = true;
      if (args[i + 1] !== undefined) scripts.push(args[++i]!);
      continue;
    }
    if (a.startsWith('--expression=')) {
      sawE = true;
      scripts.push(a.slice(13));
      continue;
    }
    if (/^-[a-zA-Z]*e./.test(a) && !a.startsWith('--')) {
      sawE = true;
      scripts.push(a.slice(a.indexOf('e') + 1));
      continue;
    }
    if (a === '-l' || a === '--line-length') {
      i++;
      continue;
    }
    if (a.startsWith('-') && a !== '-') continue;
    if (firstOperand === null) firstOperand = a;
    operandList.push({ value: a, dynamic: dyn[i] ?? false });
  }
  if (!sawE && firstOperand !== null) scripts.push(firstOperand);
  // Without -e the first operand is the script, the rest are files.
  return { scripts, files: sawE ? operandList : operandList.slice(1), problem: null };
}

/**
 * Does a sed script use a command that runs a program or touches another file: `e`, `w`, `W`, `r`, `R`, or the `e`/`w`
 * flag of `s`? A small reader of sed's grammar (addresses, `s` and `y` with any delimiter, labels, text commands);
 * anything it does not recognise counts as yes.
 */
export function sedScriptRuns(script: string): boolean {
  const n = script.length;
  let i = 0;
  const skipSpace = () => {
    while (i < n && /[\s;]/.test(script[i]!)) i++;
  };
  const readDelimited = (delim: string): boolean => {
    for (; i < n; i++) {
      if (script[i] === '\\') i++;
      else if (script[i] === delim) {
        i++;
        return true;
      } else if (script[i] === '\n') return false;
    }
    return false;
  };
  const readAddress = (): boolean => {
    if (/\d/.test(script[i] ?? '')) {
      while (i < n && /[\d~]/.test(script[i]!)) i++;
    } else if (script[i] === '$') i++;
    else if (script[i] === '/') {
      i++;
      if (!readDelimited('/')) return false;
      while (i < n && /[IM]/.test(script[i]!)) i++;
    } else if (script[i] === '\\') {
      const d = script[i + 1];
      if (!d) return false;
      i += 2;
      if (!readDelimited(d)) return false;
      while (i < n && /[IM]/.test(script[i]!)) i++;
    }
    return true;
  };
  while (true) {
    skipSpace();
    if (i >= n) return false;
    if (!readAddress()) return true;
    while (i < n && script[i] === ' ') i++;
    if (script[i] === ',') {
      i++;
      while (i < n && script[i] === ' ') i++;
      if (script[i] === '+' || script[i] === '~') i++;
      if (!readAddress()) return true;
    }
    while (i < n && /[\s!]/.test(script[i]!) && script[i] !== '\n') i++;
    const c = script[i];
    if (c === undefined) return false;
    i++;
    if (c === '{' || c === '}') continue;
    if ('ewWrR'.includes(c)) return true;
    if (c === 's' || c === 'y') {
      const d = script[i];
      if (!d || d === '\n' || d === '\\') return true;
      i++;
      if (!readDelimited(d) || !readDelimited(d)) return true;
      if (c === 's') {
        const flags = /^[0-9gpIiMmew]*/.exec(script.slice(i))![0];
        if (/[ew]/.test(flags)) return true;
        i += flags.length;
      }
      continue;
    }
    if ('aic'.includes(c)) {
      // Text to the end of the line (GNU one-liner form, or after a backslash-newline).
      while (i < n && script[i] !== '\n') {
        if (script[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (':btTvqQlL'.includes(c)) {
      while (i < n && script[i] !== ';' && script[i] !== '\n' && script[i] !== '}') i++;
      continue;
    }
    if ('pPdDnNgGhHxz=F'.includes(c)) continue;
    return true;
  }
}

function classifyNodePm(cmd: SimpleCommand, name: string, args: string[], acc: Acc, cwd: string | null): void {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    if (/^(-v|--version|-h|--help)$/.test(args[i]!)) return add(acc, cmd, 'safe', `${name} version`);
    i += /^(--prefix|-C|--dir|--cwd|-w|--workspace|--filter)$/.test(args[i]!) ? 2 : 1;
  }
  const sub = args[i] ?? '';
  if (sub === '') return name === 'yarn' || name === 'bun' ? add(acc, cmd, 'ask', `${name} installs dependencies`, 'install') : add(acc, cmd, 'safe', `${name} help`);
  if (/^(test|t|tst|run|run-script|start|stop|restart|build|lint|typecheck|format|check|exec|x|dev|serve|watch|bench|tsc|vitest|jest|eslint|prettier)$/.test(sub)) {
    if (sub === 'x' || (sub === 'exec' && name === 'npm') || (sub === 'dlx')) return add(acc, cmd, 'ask', `${name} ${sub} may download and run a package`, 'install');
    return devCommand(acc, cmd, cwd, `${name} ${sub}${args[i + 1] && !args[i + 1]!.startsWith('-') && /^run/.test(sub) ? ' ' + args[i + 1] : ''}`);
  }
  if (/^(ls|list|ll|la|root|prefix|bin|why|explain|help|version|pkg|query|fund|doctor|config|get|whoami|ping|outdated|view|info|show|search|audit|licenses|pm)$/.test(sub)) {
    if (sub === 'config' && /^(set|delete|rm|edit)$/.test(args[i + 1] ?? '')) return add(acc, cmd, 'ask', `${name} config changes settings`);
    if (sub === 'pkg' && /^(set|delete|fix)$/.test(args[i + 1] ?? '')) return devCommand(acc, cmd, cwd, `${name} pkg ${args[i + 1]}`);
    if (sub === 'audit' && args.includes('fix')) return add(acc, cmd, 'ask', `${name} audit fix changes dependencies`, 'install');
    if (/^(outdated|view|info|show|search|audit|ping|whoami)$/.test(sub)) return add(acc, cmd, 'ask', `${name} ${sub} contacts the registry`, 'network');
    return add(acc, cmd, 'safe', `${name} ${sub} is read-only`);
  }
  if (/^(publish|unpublish|deprecate|login|logout|adduser|token|owner|access|team|dist-tag|profile|star|hook|org)$/.test(sub)) return add(acc, cmd, 'danger', `${name} ${sub} changes registry or account state`);
  if (/^(install|i|ci|add|remove|rm|uninstall|un|update|up|upgrade|link|unlink|dedupe|rebuild|prune|import|create|init|dlx|global|set-script|cache|patch|store)$/.test(sub)) return add(acc, cmd, 'ask', `${name} ${sub} changes dependencies or downloads software`, 'install');
  // yarn/pnpm/bun treat unknown subcommands as script names.
  if (name !== 'npm') return devCommand(acc, cmd, cwd, `${name} ${sub}`);
  add(acc, cmd, 'ask', `npm ${sub} is not a subcommand the classifier knows`, 'unknown');
}

// ---------------------------------------------------------------- PowerShell

const PS_ALIASES: Record<string, string> = {
  gci: 'get-childitem', dir: 'get-childitem', ls: 'get-childitem', gc: 'get-content', cat: 'get-content', type: 'get-content', sls: 'select-string', pwd: 'get-location',
  gl: 'get-location', echo: 'write-output', write: 'write-output', cd: 'set-location', chdir: 'set-location', sl: 'set-location', ri: 'remove-item', rm: 'remove-item',
  del: 'remove-item', erase: 'remove-item', rd: 'remove-item', rmdir: 'remove-item', cp: 'copy-item', copy: 'copy-item', cpi: 'copy-item', mv: 'move-item', move: 'move-item',
  mi: 'move-item', ni: 'new-item', md: 'mkdir', sc: 'set-content', ac: 'add-content', iex: 'invoke-expression', iwr: 'invoke-webrequest', curl: 'invoke-webrequest',
  wget: 'invoke-webrequest', irm: 'invoke-restmethod', saps: 'start-process', start: 'start-process', spps: 'stop-process', kill: 'stop-process', gps: 'get-process',
  ps: 'get-process', gi: 'get-item', gcm: 'get-command', select: 'select-object', where: 'where-object', '?': 'where-object', '%': 'foreach-object', foreach: 'foreach-object',
  sort: 'sort-object', measure: 'measure-object', ft: 'format-table', fl: 'format-list', ren: 'rename-item', rni: 'rename-item', clc: 'clear-content', tee: 'tee-object', gv: 'get-variable',
};
const PS_SAFE = /^(get-(childitem|content|location|item|itemproperty|process|date|command|help|variable|host|service|alias|psdrive|filehash|member|culture|computerinfo|module|executionpolicy|history|unique|random)|select-string|select-object|where-object|sort-object|measure-object|format-table|format-list|format-wide|out-string|out-host|out-null|write-output|write-host|write-verbose|write-debug|write-warning|test-path|resolve-path|split-path|join-path|convertto-json|convertfrom-json|convertto-csv|convertfrom-csv|compare-object|group-object|set-location|push-location|pop-location|foreach-object|tee-object|whoami|hostname|ver|where)$/;
const PS_WRITE = /^(set-content|add-content|out-file|new-item|mkdir|copy-item|move-item|rename-item|clear-content|set-item|expand-archive|compress-archive|export-csv|export-clixml)$/;
const PS_DANGER = /^(remove-item|remove-itemproperty|format-volume|clear-disk|initialize-disk|remove-partition|stop-computer|restart-computer|invoke-expression|set-executionpolicy|new-service|set-service|stop-service|remove-service|start-process|stop-process|set-itemproperty|new-itemproperty|invoke-command|enter-pssession|new-pssession|register-scheduledtask|unregister-scheduledtask|set-mppreference|add-mppreference|disable-windowsoptionalfeature|uninstall-package|clear-recyclebin|invoke-wmimethod|invoke-cimmethod|set-acl|add-type|import-module|install-module|install-package|new-localuser|remove-localuser|add-localgroupmember|clear-eventlog|wevtutil|vssadmin|bcdedit|diskpart|format|reg|schtasks|net|netsh|takeown|icacls|cipher|shutdown|logoff|rundll32|regsvr32|mshta|wscript|cscript|certutil|bitsadmin|cmd)$/;

/** Conservative classifier for PowerShell command lines. */
export function classifyPowerShell(command: string, ctx: PathContext): CommandClassification {
  const findings: CommandFinding[] = [];
  const writes: string[] = [];
  const parsed: ParsedShell = { commands: [], unparseable: false, hasHeredoc: false };
  const add2 = (level: CommandLevel, reason: string, text?: string, tag?: CommandTag) => findings.push({ level, reason, command: text, ...(tag ? { tag } : {}) });
  const secretReads = new Set<string>();
  if (command.trim() === '') return { level: 'safe', reason: 'empty command', findings, parsed, writes, secretReads: [], readsEnvironment: false };

  if (/-e(nc(odedcommand)?)?\s+[A-Za-z0-9+/=]{16,}/i.test(command)) add2('danger', 'runs an encoded PowerShell command');
  if (/\$\(|`|@\(|\$\{|&\s*\(|\[scriptblock\]|\.invoke\(|::(create|start|load|downloadstring|downloadfile)\(/i.test(command)) add2('ask', 'uses sub-expressions or .NET calls that cannot be analysed');
  if (/(invoke-webrequest|invoke-restmethod|\biwr\b|\birm\b|\bcurl\b|\bwget\b|downloadstring|net\.webclient)[\s\S]*\|\s*(iex|invoke-expression)\b/i.test(command) || /(iex|invoke-expression)\s*\(?\s*\(?\s*(new-object\s+net\.webclient|iwr|irm|invoke-webrequest|invoke-restmethod|curl|wget)/i.test(command)) {
    add2('danger', 'downloads code and runs it');
  }

  // Split on statement and pipeline separators outside quotes.
  const segments: { text: string; piped: boolean }[] = [];
  let cur = '';
  let quote: string | null = null;
  let piped = false;
  const flush = (nextPiped: boolean) => {
    if (cur.trim()) segments.push({ text: cur.trim(), piped });
    cur = '';
    piped = nextPiped;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ';' || c === '\n') flush(false);
    else if (c === '|' && command[i + 1] === '|') {
      flush(false);
      i++;
    } else if (c === '&' && command[i + 1] === '&') {
      flush(false);
      i++;
    } else if (c === '|') flush(true);
    else cur += c;
  }
  if (quote) add2('ask', 'unterminated quote');
  flush(false);

  let cwd: string | null = ctx.cwd;
  for (const seg of segments) {
    const tokens = seg.text.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    let first = (tokens[0] ?? '').replace(/^[&.]\s*/, '');
    if (first === '' && tokens.length > 1) first = tokens[1]!;
    const unq = (t: string) => t.replace(/^(['"])([\s\S]*)\1$/, '$2');
    const rawName = unq(first);
    let name = baseName(rawName);
    name = PS_ALIASES[name] ?? name;
    const rest = tokens.slice(tokens[0] === '&' || tokens[0] === '.' ? 2 : 1).map(unq);
    const pathArgs = rest.filter((a, i) => !a.startsWith('-') && !(rest[i - 1] ?? '').match(/^-(value|encoding|filter|include|exclude|pattern|itemtype|type|name|property|first|last|depth)$/i));
    if (!/^(ssh|scp|sftp|ssh-add)(\.exe)?$/i.test(baseName(rawName))) {
      for (const a of rest) {
        const secret = secretOperand(ctx, a, /[$](?!HOME\b|env:USERPROFILE\b)/i.test(a), cwd);
        if (secret) secretReads.add(secret);
      }
    }

    if (/>>?\s*\S/.test(seg.text.replace(/"[^"]*"|'[^']*'/g, '""')) && !/^(2>&1|\*>&1)$/.test(seg.text)) {
      const m = /(?:^|[^2*])>>?\s*("[^"]*"|'[^']*'|\S+)/.exec(seg.text);
      if (m && !/^&?1$/.test(m[1]!)) classifyPsWrite(unq(m[1]!), 'redirects output to');
    }
    if (PS_SAFE.test(name)) {
      if (name === 'set-location' || name === 'push-location') {
        const target = pathArgs[0];
        cwd = target && !/[$*?]/.test(target) ? resolvePath(ctx, target, cwd ?? ctx.cwd) : target ? null : cwd;
        add2('safe', 'changes directory', seg.text);
        continue;
      }
      if (name === 'pop-location') cwd = null;
      if (name === 'foreach-object' || name === 'where-object') {
        if (/\{[\s\S]*\b(remove-item|rm|del|invoke-expression|iex|start-process|set-content|out-file)\b/i.test(seg.text)) add2('ask', 'script block runs other commands', seg.text);
      }
      for (const a of pathArgs) {
        if (/[$]/.test(a)) continue;
        if (/^([A-Za-z]:[\\/]|[\\/~]|\.\.)/.test(a)) {
          const facts = pathFacts(ctx, resolvePath(ctx, a.replace(/[*?].*$/, ''), cwd ?? ctx.cwd));
          if (facts.secret) add2('danger', `reads ${facts.abs} (${facts.why})`, seg.text);
          else if (!facts.inWorkspace && !facts.inTmp) add2('ask', `reads ${facts.abs}, which is outside the workspace`, seg.text, 'read_outside');
        }
      }
      add2('safe', `${name} is read-only`, seg.text);
      continue;
    }
    if (name === 'remove-item') {
      const recursive = rest.some((a) => /^-(r|rec|recurse|s)$/i.test(a) || /^\/s$/i.test(a));
      let inside = pathArgs.length > 0 && cwd !== null;
      for (const a of pathArgs) {
        const abs = resolvePath(ctx, a.replace(/[\\/]?\*+$/, ''), cwd ?? ctx.cwd);
        if (/^[A-Za-z]:\\?$/.test(abs) || abs === ctx.home) add2('catastrophic', `would wipe ${abs}`, seg.text);
        const facts = pathFacts(ctx, abs);
        if (/[$]/.test(a) || facts.protectedWrite || (!facts.inWorkspace && !facts.inTmp) || ctx.workspaceRoots.some((w) => ctx.pathApi.normalize(w) === facts.abs)) inside = false;
      }
      add2(recursive ? 'danger' : 'ask', recursive ? 'Remove-Item -Recurse deletes directories recursively' : 'deletes files', seg.text, inside ? (recursive ? 'delete_recursive' : 'delete') : undefined);
      continue;
    }
    if (name === 'invoke-webrequest' || name === 'invoke-restmethod') {
      if (rest.some((a) => /^-(method|body|infile|form)$/i.test(a))) add2('danger', `${name} sends data to the network (possible exfiltration)`, seg.text);
      else add2('ask', `${name} accesses the network`, seg.text, 'network');
      const o = rest.findIndex((a) => /^-(outfile|o)$/i.test(a));
      if (o !== -1 && rest[o + 1]) classifyPsWrite(rest[o + 1]!, 'downloads to');
      continue;
    }
    if (PS_WRITE.test(name)) {
      const targets = name === 'copy-item' || name === 'move-item' ? pathArgs.slice(-1) : pathArgs.slice(0, 1);
      if (targets.length === 0 || cwd === null) add2('ask', `${name} writes to a path that could not be determined`, seg.text);
      for (const t of targets) classifyPsWrite(t, `${name} writes`);
      if (name === 'move-item') for (const s of pathArgs.slice(0, -1)) classifyPsWrite(s, 'moves');
      continue;
    }
    if (PS_DANGER.test(name)) {
      add2('danger', `${rawName} is on the danger list`, seg.text);
      continue;
    }
    if (/^[a-z]+-[a-z]+$/.test(name)) {
      add2('ask', `${rawName} is not a cmdlet the classifier knows`, seg.text, 'unknown');
      continue;
    }
    // Native executable: reuse the POSIX argv classifier.
    const fake: SimpleCommand = { name: rawName, args: rest, dynamicArgs: rest.map((a) => /[$*?]/.test(a)), dynamicName: /[$]/.test(rawName), assignments: [], redirects: [], text: seg.text, pipedFrom: seg.piped, pipesTo: false, pipeline: 0, depth: 0 };
    const acc: Acc = { findings, writes, ctx, cwd, opts: {} };
    if (fake.dynamicName) add2('ask', 'the command name is computed at run time', seg.text);
    else classifyArgv(fake, rawName, rest, fake.dynamicArgs, 0, { commands: [fake], unparseable: false, hasHeredoc: false }, acc, cwd, 0);
  }

  function classifyPsWrite(target: string, what: string): void {
    if (/[$*?]/.test(target)) return void add2('ask', `${what} a path that is only known at run time`);
    const facts = pathFacts(ctx, resolvePath(ctx, target, cwd ?? ctx.cwd));
    if (facts.harmlessDevice) return;
    writes.push(facts.abs);
    if (facts.protectedWrite) add2('danger', `${what} ${facts.abs} (${facts.why})`);
    else if (facts.inWorkspace || facts.inTmp) add2('workspace', `${what} ${facts.abs}`);
    else add2('ask', `${what} ${facts.abs}, which is outside the workspace`, undefined, 'write_outside');
  }

  let level: CommandLevel = 'safe';
  for (const f of findings) level = maxLevel(level, f.level);
  const top = findings.filter((f) => f.level === level);
  return { level, reason: top.map((f) => f.reason).filter((r, i, a) => a.indexOf(r) === i).slice(0, 3).join('; ') || 'read-only command', findings, parsed, writes, secretReads: [...secretReads], readsEnvironment: false };
}

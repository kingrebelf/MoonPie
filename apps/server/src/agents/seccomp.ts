/**
 * A seccomp filter for the bubblewrap sandbox (`agents.sandbox.seccomp`, SEC-F06), written as classic BPF by hand so
 * no native library (libseccomp) is needed. bwrap loads it with `--seccomp <fd>` into the sandboxed process, after its
 * own namespace setup, so bwrap itself is unaffected.
 *
 * The filter is a deny list, close to Docker's default profile for the calls an unprivileged build never needs:
 * debugging other processes, mounting, kernel keyrings, BPF, io_uring, perf, kernel modules, kexec, handles by
 * inode, swap, reboot, joining or creating user namespaces. Each fails with EPERM (not a kill), so a program that
 * probes for a feature gets an ordinary error. `clone3` answers ENOSYS so libc falls back to `clone`, whose flags
 * can be inspected (clone3 passes them in memory, which a seccomp filter cannot read).
 *
 * System calls of another ABI (32-bit `int 0x80` on x86_64, x32, arm32 compat on arm64) are refused as a whole:
 * their numbers differ and would slip past the list.
 */

/** `struct sock_filter`: one classic BPF instruction. */
export interface BpfInstruction {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

// BPF opcodes (linux/filter.h).
export const BPF_LD_W_ABS = 0x20; // BPF_LD | BPF_W | BPF_ABS
export const BPF_JEQ_K = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
export const BPF_JGE_K = 0x35; // BPF_JMP | BPF_JGE | BPF_K
export const BPF_JSET_K = 0x45; // BPF_JMP | BPF_JSET | BPF_K
export const BPF_RET_K = 0x06; // BPF_RET | BPF_K

// Return values (linux/seccomp.h).
export const SECCOMP_RET_ALLOW = 0x7fff0000;
export const SECCOMP_RET_ERRNO = 0x00050000;
export const EPERM = 1;
export const ENOSYS = 38;

// Offsets in `struct seccomp_data` (little-endian: the low 32 bits of an argument come first).
const OFFSET_NR = 0;
const OFFSET_ARCH = 4;
const OFFSET_ARG0_LOW = 16;

export const AUDIT_ARCH_X86_64 = 0xc000003e;
export const AUDIT_ARCH_AARCH64 = 0xc00000b7;
const X32_SYSCALL_BIT = 0x40000000;
const CLONE_NEWUSER = 0x10000000;

/** The calls the filter refuses, by name; `clone`, `clone3` and `personality` are handled separately. */
export const SECCOMP_DENIED = [
  'ptrace', 'process_vm_readv', 'process_vm_writev', 'kcmp',
  'mount', 'umount2', 'pivot_root', 'open_tree', 'move_mount', 'fsopen', 'fsconfig', 'fsmount', 'fspick', 'mount_setattr',
  'keyctl', 'add_key', 'request_key',
  'bpf', 'userfaultfd', 'perf_event_open',
  'io_uring_setup', 'io_uring_enter', 'io_uring_register',
  'kexec_load', 'kexec_file_load', 'init_module', 'finit_module', 'delete_module',
  'open_by_handle_at', 'name_to_handle_at', 'lookup_dcookie',
  'swapon', 'swapoff', 'reboot', 'acct', 'quotactl', 'quotactl_fd', 'nfsservctl', 'vhangup', 'syslog',
  'settimeofday', 'clock_settime', 'adjtimex', 'clock_adjtime',
  'setns', 'unshare',
] as const;
type Denied = (typeof SECCOMP_DENIED)[number];

interface ArchTable {
  audit: number;
  /** x86_64 only: refuse x32 numbers (bit 30 set). */
  x32: boolean;
  numbers: Record<Denied | 'clone' | 'clone3' | 'personality', number> & Partial<Record<'iopl' | 'ioperm' | 'uselib', number>>;
}

/** From the kernel's unistd_64.h (x86_64) and asm-generic/unistd.h (arm64). */
const TABLES: Record<'x64' | 'arm64', ArchTable> = {
  x64: {
    audit: AUDIT_ARCH_X86_64,
    x32: true,
    numbers: {
      ptrace: 101, process_vm_readv: 310, process_vm_writev: 311, kcmp: 312,
      mount: 165, umount2: 166, pivot_root: 155, open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, mount_setattr: 442,
      keyctl: 250, add_key: 248, request_key: 249,
      bpf: 321, userfaultfd: 323, perf_event_open: 298,
      io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
      kexec_load: 246, kexec_file_load: 320, init_module: 175, finit_module: 313, delete_module: 176,
      open_by_handle_at: 304, name_to_handle_at: 303, lookup_dcookie: 212,
      swapon: 167, swapoff: 168, reboot: 169, acct: 163, quotactl: 179, quotactl_fd: 443, nfsservctl: 180, vhangup: 153, syslog: 103,
      settimeofday: 164, clock_settime: 227, adjtimex: 159, clock_adjtime: 305,
      setns: 308, unshare: 272,
      clone: 56, clone3: 435, personality: 135,
      iopl: 172, ioperm: 173, uselib: 134,
    },
  },
  arm64: {
    audit: AUDIT_ARCH_AARCH64,
    x32: false,
    numbers: {
      ptrace: 117, process_vm_readv: 270, process_vm_writev: 271, kcmp: 272,
      mount: 40, umount2: 39, pivot_root: 41, open_tree: 428, move_mount: 429, fsopen: 430, fsconfig: 431, fsmount: 432, fspick: 433, mount_setattr: 442,
      keyctl: 219, add_key: 217, request_key: 218,
      bpf: 280, userfaultfd: 282, perf_event_open: 241,
      io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
      kexec_load: 104, kexec_file_load: 294, init_module: 105, finit_module: 273, delete_module: 106,
      open_by_handle_at: 265, name_to_handle_at: 264, lookup_dcookie: 18,
      swapon: 224, swapoff: 225, reboot: 142, acct: 89, quotactl: 60, quotactl_fd: 443, nfsservctl: 42, vhangup: 58, syslog: 116,
      settimeofday: 170, clock_settime: 112, adjtimex: 171, clock_adjtime: 266,
      setns: 268, unshare: 97,
      clone: 220, clone3: 435, personality: 92,
    },
  },
};

/** `personality()` arguments that only query or set the usual Linux persona (Docker's default profile allows these). */
const PERSONALITY_ALLOWED = [0x0, 0x8, 0x20000, 0x20008, 0xffffffff];

/** Architectures the filter is written for: `x64` and `arm64` (Node's `process.arch` names). */
export function seccompSupported(arch: string = process.arch): arch is 'x64' | 'arm64' {
  return arch === 'x64' || arch === 'arm64';
}

const ins = (code: number, k: number, jt = 0, jf = 0): BpfInstruction => ({ code, jt, jf, k: k >>> 0 });
const ret = (value: number): BpfInstruction => ins(BPF_RET_K, value);
const errno = (code: number): number => SECCOMP_RET_ERRNO | (code & 0xffff);

/** The filter program for `arch`, or null on an architecture it is not written for. */
export function seccompProgram(arch: string = process.arch): BpfInstruction[] | null {
  if (!seccompSupported(arch)) return null;
  const table = TABLES[arch];
  const n = table.numbers;
  const out: BpfInstruction[] = [];
  // Another ABI: refused as a whole.
  out.push(ins(BPF_LD_W_ABS, OFFSET_ARCH), ins(BPF_JEQ_K, table.audit, 1, 0), ret(errno(EPERM)));
  out.push(ins(BPF_LD_W_ABS, OFFSET_NR));
  if (table.x32) out.push(ins(BPF_JGE_K, X32_SYSCALL_BIT, 0, 1), ret(errno(EPERM)));
  // clone(flags, ...) and unshare(flags): refused when they would create a user namespace.
  for (const nr of [n.clone, n.unshare]) {
    out.push(ins(BPF_JEQ_K, nr, 0, 4), ins(BPF_LD_W_ABS, OFFSET_ARG0_LOW), ins(BPF_JSET_K, CLONE_NEWUSER, 0, 1), ret(errno(EPERM)), ret(SECCOMP_RET_ALLOW));
  }
  out.push(ins(BPF_JEQ_K, n.clone3, 0, 1), ret(errno(ENOSYS)));
  // personality(): only the harmless values.
  out.push(ins(BPF_JEQ_K, n.personality, 0, PERSONALITY_ALLOWED.length + 3), ins(BPF_LD_W_ABS, OFFSET_ARG0_LOW));
  PERSONALITY_ALLOWED.forEach((value, index) => out.push(ins(BPF_JEQ_K, value, PERSONALITY_ALLOWED.length - index, 0)));
  out.push(ret(errno(EPERM)), ret(SECCOMP_RET_ALLOW));
  const denied: number[] = [...SECCOMP_DENIED.filter((name) => name !== 'unshare').map((name) => n[name]), ...(['iopl', 'ioperm', 'uselib'] as const).flatMap((name) => (n[name] === undefined ? [] : [n[name] as number]))];
  for (const nr of denied) out.push(ins(BPF_JEQ_K, nr, 0, 1), ret(errno(EPERM)));
  out.push(ret(SECCOMP_RET_ALLOW));
  return out;
}

/** The program as `struct sock_filter[]` bytes (8 per instruction, host byte order: little-endian on both arches). */
export function encodeBpf(program: readonly BpfInstruction[]): Buffer {
  const buffer = Buffer.alloc(program.length * 8);
  program.forEach((instruction, index) => {
    const at = index * 8;
    buffer.writeUInt16LE(instruction.code, at);
    buffer.writeUInt8(instruction.jt, at + 2);
    buffer.writeUInt8(instruction.jf, at + 3);
    buffer.writeUInt32LE(instruction.k >>> 0, at + 4);
  });
  return buffer;
}

/**
 * Run a program over one `seccomp_data` (tests): what the kernel would answer for system call `nr` with first argument
 * `arg0` on `arch`. Supports exactly the instructions `seccompProgram` emits.
 */
export function evaluateBpf(program: readonly BpfInstruction[], data: { nr: number; arch: number; arg0?: number }): number {
  let acc = 0;
  for (let pc = 0; pc < program.length; ) {
    const { code, jt, jf, k } = program[pc] as BpfInstruction;
    switch (code) {
      case BPF_LD_W_ABS:
        acc = k === OFFSET_NR ? data.nr >>> 0 : k === OFFSET_ARCH ? data.arch >>> 0 : k === OFFSET_ARG0_LOW ? (data.arg0 ?? 0) >>> 0 : 0;
        pc += 1;
        break;
      case BPF_JEQ_K:
        pc += 1 + (acc === k ? jt : jf);
        break;
      case BPF_JGE_K:
        pc += 1 + (acc >= k ? jt : jf);
        break;
      case BPF_JSET_K:
        pc += 1 + ((acc & k) !== 0 ? jt : jf);
        break;
      case BPF_RET_K:
        return k;
      default:
        throw new Error(`unknown BPF opcode ${code}`);
    }
  }
  throw new Error('BPF program fell off its end');
}

/** System call number of `name` on `arch` (tests and docs). */
export function syscallNumber(name: Denied | 'clone' | 'clone3' | 'personality', arch: 'x64' | 'arm64' = 'x64'): number {
  return TABLES[arch].numbers[name];
}

export const SECCOMP_ARCH_AUDIT = { x64: AUDIT_ARCH_X86_64, arm64: AUDIT_ARCH_AARCH64 } as const;

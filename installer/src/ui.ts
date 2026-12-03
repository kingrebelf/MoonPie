import pc from 'picocolors';
import type { Ui } from './apply.js';
import type { DownloadProgress } from './download.js';
import { formatBytes } from './util.js';

/** Plain line output for `--yes` runs and logs. Confirmations answer with their fallback unless `assumeYes`. */
export function plainUi(options: { assumeYes: boolean; write?: (line: string) => void }): Ui {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const lastShown = new Map<string, number>();
  return {
    step: (title) => write(`\n== ${title}`),
    info: (line) => write(`   ${line}`),
    warn: (line) => write(` ! ${line}`),
    ok: (line) => write(` ✓ ${line}`),
    confirm: async (question, fallback) => {
      const answer = options.assumeYes ? true : fallback;
      write(` ? ${question.split('\n')[0]} -> ${answer ? 'yes' : 'no'} (non-interactive)`);
      return answer;
    },
    progress: (progress: DownloadProgress) => {
      const name = progress.spec.dest.split('/').pop() ?? progress.spec.dest;
      if (progress.phase === 'downloading') {
        const now = Date.now();
        if (now - (lastShown.get(name) ?? 0) < 5000) return;
        lastShown.set(name, now);
        write(`   ${name}: ${formatBytes(progress.received)}${progress.total ? ` of ${formatBytes(progress.total)} (${Math.floor((progress.received / progress.total) * 100)}%)` : ''}`);
      } else write(`   ${name}: ${progress.phase === 'skipped' ? 'already present' : progress.phase}`);
    },
    secret: (label, value) => write(`\n   ${label}:\n\n       ${value}\n`),
  };
}

/** One-line progress bar. */
export function bar(fraction: number, width = 24): string {
  const filled = Math.max(0, Math.min(width, Math.round(fraction * width)));
  return `${pc.cyan('█'.repeat(filled))}${pc.dim('░'.repeat(width - filled))}`;
}

/** Interactive output: coloured lines and live download bars on a TTY. */
export function fancyUi(confirm: (question: string, fallback: boolean) => Promise<boolean>): Ui {
  const out = process.stdout;
  let liveLine = false;
  const clearLive = (): void => {
    if (liveLine) out.write('\r\u001b[2K');
    liveLine = false;
  };
  const line = (text: string): void => {
    clearLive();
    out.write(`${text}\n`);
  };
  return {
    step: (title) => line(`\n${pc.bold(pc.magenta('◆'))} ${pc.bold(title)}`),
    info: (text) => line(`${pc.dim('│')} ${text.split('\n').join(`\n${pc.dim('│')} `)}`),
    warn: (text) => line(`${pc.yellow('▲')} ${pc.yellow(text.split('\n').join('\n  '))}`),
    ok: (text) => line(`${pc.green('✓')} ${text}`),
    confirm: async (question, fallback) => {
      clearLive();
      return confirm(question, fallback);
    },
    progress: (progress) => {
      const name = (progress.spec.dest.split('/').pop() ?? '').slice(0, 44);
      if (progress.phase === 'downloading' && out.isTTY) {
        const fraction = progress.total ? progress.received / progress.total : 0;
        out.write(`\r\u001b[2K${pc.dim('│')} ${bar(fraction)} ${progress.total ? `${Math.floor(fraction * 100)}%`.padStart(4) : ''} ${formatBytes(progress.received)}${progress.total ? ` / ${formatBytes(progress.total)}` : ''}  ${name}`);
        liveLine = true;
      } else if (progress.phase === 'verifying') line(`${pc.dim('│')} checking sha256 of ${name}`);
      else if (progress.phase === 'done') line(`${pc.green('✓')} ${name}`);
      else if (progress.phase === 'skipped') line(`${pc.dim('│')} ${name}: already present`);
    },
    secret: (label, value) => line(`\n${pc.bold(label)}\n\n    ${pc.bold(pc.cyan(value))}\n`),
  };
}

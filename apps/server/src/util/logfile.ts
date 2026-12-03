import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** Append-only log file that rotates by size: `name.log` → `name.log.1` → … → `name.log.<keep>`. */
export class RotatingLog {
  private fd: number | null = null;
  private size = 0;

  constructor(
    readonly file: string,
    private readonly maxBytes = 20 * 1024 * 1024,
    private readonly keep = 5,
  ) {}

  write(data: Buffer | string): void {
    const buffer = typeof data === 'string' ? Buffer.from(data) : data;
    if (this.fd === null) this.open();
    if (this.size + buffer.length > this.maxBytes && this.size > 0) this.rotate();
    writeSync(this.fd as number, buffer);
    this.size += buffer.length;
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }

  private open(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    this.fd = openSync(this.file, 'a', 0o640);
    this.size = statSync(this.file).size;
  }

  private rotate(): void {
    this.close();
    const oldest = `${this.file}.${this.keep}`;
    if (existsSync(oldest)) unlinkSync(oldest);
    for (let index = this.keep - 1; index >= 1; index -= 1) {
      const from = `${this.file}.${index}`;
      if (existsSync(from)) renameSync(from, `${this.file}.${index + 1}`);
    }
    renameSync(this.file, `${this.file}.1`);
    this.open();
  }
}
